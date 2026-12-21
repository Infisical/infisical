package approvals_test

import (
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fakes/smtp"
	"github.com/Infisical/infisical/tests/fakes/webhook"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/fixture/secretmanager"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/infra/fakenet"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

// Event alerts are dispatched by the event outbox relay after the request commits.
const alertDispatch = 30 * time.Second

const (
	changePolicyResource = "secret.change-policy"
	changeRequestedEvent = "secret.change-policy.change-requested"
	changeApprovedEvent  = "secret.change-policy.change-request-approved"
	changeRejectedEvent  = "secret.change-policy.change-request-rejected"
	alertedChangePolicy  = "prod changes"
	rejectionQuietWindow = 15 * time.Second

	changeRequestedSubject = "Infisical Secret Change Request Alert"
)

// changePolicyAlert alerts on one policy's event by posting to a fresh webhook.
func changePolicyAlert(t *testing.T, p protectedProject, policyID uuid.UUID, eventType string) (*fixture.WebhookSink, uuid.UUID) {
	t.Helper()
	sink := fixture.NewWebhookSink(t, p.tn, webhook.Service)
	alertID := fixture.NewAlert(t, p.tn.Admin, map[string]any{
		"name": "changes-" + id.Short(), "projectId": p.proj.ID, "resourceType": changePolicyResource,
		"resourceId": policyID.String(), "eventType": eventType,
		"channels": []map[string]any{fixture.WebhookChannel(sink.URL)},
	})
	return sink, alertID
}

// approversAlert emails whoever approves the change request on one policy's event, as the
// policy wizard sets up for a new policy.
func approversAlert(t *testing.T, tn *harness.Tenant, proj *fixture.Project, policyID uuid.UUID, eventType string) {
	t.Helper()
	fixture.NewAlert(t, tn.Admin, map[string]any{
		"name": "approvers-" + id.Short(), "projectId": proj.ID, "resourceType": changePolicyResource,
		"resourceId": policyID.String(), "eventType": eventType,
		"channels": []map[string]any{fixture.ApproversEmailChannel(proj.ID)},
	})
}

func expectAlertEmail(t *testing.T, tn *harness.Tenant, addr, subject string) {
	t.Helper()
	tn.Mail(t).ExpectEvent[smtp.MessageReceived](t, func(e smtp.MessageReceived) bool {
		return e.Recipient == strings.ToLower(addr) && strings.Contains(e.Message.Subject, subject)
	}, fakenet.Within(alertDispatch))
}

// alertPost is the part of an alert's webhook post these tests read.
type alertPost struct {
	Type  string
	Item  string
	Field map[string]string
}

func expectAlert(t *testing.T, sink *fixture.WebhookSink) alertPost {
	t.Helper()
	got := sink.ExpectEvent[webhook.DeliveryReceived](t, nil, fakenet.Within(alertDispatch))
	var body struct {
		Type string `json:"type"`
		Data struct {
			Items []struct {
				ID     string `json:"id"`
				Fields []struct {
					Label string `json:"label"`
					Value string `json:"value"`
				} `json:"fields"`
			} `json:"items"`
		} `json:"data"`
	}
	require.NoError(t, got.Decode(&body), got.Body)
	require.Len(t, body.Data.Items, 1)
	post := alertPost{Type: body.Type, Item: body.Data.Items[0].ID, Field: map[string]string{}}
	for _, f := range body.Data.Items[0].Fields {
		post.Field[f.Label] = f.Value
	}
	return post
}

func TestSecretChangeAlert_Delivery(t *testing.T) {
	t.Parallel()

	t.Run("should post the requester, policy and folder when a change is held for review", func(t *testing.T) {
		t.Parallel()

		// Setup
		p := newProtectedProject(t, named(alertedChangePolicy))
		sink, _ := changePolicyAlert(t, p, p.policyID, changeRequestedEvent)

		// Action
		held := heldRequest(t, p.proj, createSecret(t, p.committer, p.proj, "API_KEY", "value").Body)

		// Assert
		post := expectAlert(t, sink)
		require.Equal(t, "com.infisical."+changeRequestedEvent, post.Type)
		require.Equal(t, held.ID.String(), post.Item)
		require.Contains(t, post.Field["Requester"], strings.ToLower(p.committer.Email))
		require.Equal(t, alertedChangePolicy, post.Field["Policy"])
		require.Equal(t, "dev", post.Field["Environment"])
		require.Equal(t, "/", post.Field["Secret Path"])
	})

	t.Run("should post when the review that meets the policy approves the change", func(t *testing.T) {
		t.Parallel()

		// Setup
		p := newProtectedProject(t)
		sink, _ := changePolicyAlert(t, p, p.policyID, changeApprovedEvent)
		held := heldRequest(t, p.proj, createSecret(t, p.committer, p.proj, "API_KEY", "value").Body)

		// Action
		secretmanager.ApproveRequest(t, p.reviewer, held.ID)

		// Assert
		post := expectAlert(t, sink)
		require.Equal(t, "com.infisical."+changeApprovedEvent, post.Type)
		require.Equal(t, held.ID.String(), post.Item)
	})

	t.Run("should post a rejection once when the reviewer rejects the change again", func(t *testing.T) {
		t.Parallel()

		// Setup
		p := newProtectedProject(t)
		sink, _ := changePolicyAlert(t, p, p.policyID, changeRejectedEvent)
		held := heldRequest(t, p.proj, createSecret(t, p.committer, p.proj, "API_KEY", "value").Body)
		reject(t, p.reviewer, held.ID)
		post := expectAlert(t, sink)

		// Action
		reject(t, p.reviewer, held.ID)

		// Assert
		require.Equal(t, "com.infisical."+changeRejectedEvent, post.Type)
		require.Equal(t, held.ID.String(), post.Item)
		sink.ExpectNoEvent[webhook.DeliveryReceived](t, nil, fakenet.Within(rejectionQuietWindow))
	})

	t.Run("should post only to the policy the change falls under", func(t *testing.T) {
		t.Parallel()

		// Setup
		p := newProtectedProject(t)
		otherPolicyID := newPolicy(t, p.proj, []policyMember{userMember(p.reviewer)},
			func(body *api.CreateSecretApprovalPolicyJSONRequestBody) { body.Environment = new("staging") })
		watched, _ := changePolicyAlert(t, p, p.policyID, changeRequestedEvent)
		unwatched, _ := changePolicyAlert(t, p, otherPolicyID, changeRequestedEvent)

		// Action
		heldRequest(t, p.proj, createSecret(t, p.committer, p.proj, "API_KEY", "value").Body)

		// Assert
		expectAlert(t, watched)
		unwatched.ExpectNoEvent[webhook.DeliveryReceived](t, nil)
	})
}

func TestSecretChangeAlert_Manage(t *testing.T) {
	t.Parallel()

	t.Run("should delete a policy's alerts when the policy is deleted", func(t *testing.T) {
		t.Parallel()

		// Setup
		p := newProtectedProject(t)
		_, alertID := changePolicyAlert(t, p, p.policyID, changeRequestedEvent)

		// Action
		res, err := p.tn.Admin.API.DeleteSecretApprovalPolicyWithResponse(t.Context(), p.policyID.String())

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, res.StatusCode(), "deleting the policy: %s", apierr.Body(res.Body))
		gone, err := p.tn.Admin.API.GetAlertByIdWithResponse(t.Context(), alertID)
		require.NoError(t, err)
		require.Equalf(t, http.StatusNotFound, gone.StatusCode(), "body: %s", apierr.Body(gone.Body))
	})
}
