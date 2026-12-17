package accessapprovals_test

import (
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fakes/smtp"
	"github.com/Infisical/infisical/tests/fakes/webhook"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/infra/fakenet"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

// Event alerts are dispatched by the event outbox relay after the request commits.
const alertDispatch = 30 * time.Second

const (
	accessPolicyResource = "secret.access-policy"
	accessRequestedEvent = "secret.access-policy.access-requested"
	accessApprovedEvent  = "secret.access-policy.access-request-approved"
	accessDeniedEvent    = "secret.access-policy.access-request-denied"
	accessBypassedEvent  = "secret.access-policy.access-request-bypassed"

	accessRequestedSubject = "Infisical Secret Access Request Alert"
	accessBypassedSubject  = "Infisical Secret Access Break-Glass Alert"
)

func policyAlertBody(g guarded, policyID, eventType string, channels ...map[string]any) map[string]any {
	return map[string]any{
		"name": "access-" + id.Short(), "projectId": g.proj.ID, "resourceType": accessPolicyResource,
		"resourceId": policyID, "eventType": eventType, "channels": channels,
	}
}

// policyAlert alerts on one policy's event by posting to a fresh webhook.
func policyAlert(t *testing.T, g guarded, policyID, eventType string) (*fixture.WebhookSink, uuid.UUID) {
	t.Helper()
	sink := fixture.NewWebhookSink(t, g.tn, webhook.Service)
	alertID := fixture.NewAlert(t, g.tn.Admin, policyAlertBody(g, policyID, eventType, fixture.WebhookChannel(sink.URL)))
	return sink, alertID
}

// approversAlert emails whoever approves the request on one policy's event, as the policy
// wizard sets up for a new policy.
func approversAlert(t *testing.T, g guarded, policyID, eventType string) {
	t.Helper()
	fixture.NewAlert(t, g.tn.Admin, policyAlertBody(g, policyID, eventType, fixture.ApproversEmailChannel(g.proj.ID)))
}

func expectAlertEmail(t *testing.T, g guarded, addr, subject string) {
	t.Helper()
	g.tn.Mail(t).ExpectEvent[smtp.MessageReceived](t, func(e smtp.MessageReceived) bool {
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

func TestAccessApprovalAlert_Delivery(t *testing.T) {
	t.Parallel()

	t.Run("should post the requester, policy and requested scope when access is requested", func(t *testing.T) {
		t.Parallel()

		// Setup
		g := newGuarded(t)
		sink, _ := policyAlert(t, g, g.policyID, accessRequestedEvent)

		// Action
		requestID := openRequest(t, g.requester, g.proj, guardedPath, map[string]any{"note": "deploying the fix"})

		// Assert
		post := expectAlert(t, sink)
		require.Equal(t, "com.infisical."+accessRequestedEvent, post.Type)
		require.Equal(t, requestID, post.Item)
		require.Contains(t, post.Field["Requester"], strings.ToLower(g.requester.Email))
		require.Equal(t, mustGetPolicy(t, g.proj, g.policyID).Name, post.Field["Policy"])
		require.Equal(t, "dev", post.Field["Environment"])
		require.Equal(t, guardedPath, post.Field["Secret Path"])
		require.Equal(t, "Permanent", post.Field["Duration"])
		require.Equal(t, "deploying the fix", post.Field["Justification"])
	})

	t.Run("should post when a request is approved", func(t *testing.T) {
		t.Parallel()

		// Setup
		g := newGuarded(t)
		sink, _ := policyAlert(t, g, g.policyID, accessApprovedEvent)
		requestID := openRequest(t, g.requester, g.proj, guardedPath, temporary("1h"))

		// Action
		approve(t, g.approver, requestID)

		// Assert
		post := expectAlert(t, sink)
		require.Equal(t, "com.infisical."+accessApprovedEvent, post.Type)
		require.Equal(t, requestID, post.Item)
		require.Equal(t, "1 hour", post.Field["Duration"])
	})

	t.Run("should post when a request is denied", func(t *testing.T) {
		t.Parallel()

		// Setup
		g := newGuarded(t)
		sink, _ := policyAlert(t, g, g.policyID, accessDeniedEvent)
		requestID := openRequest(t, g.requester, g.proj, guardedPath, nil)

		// Action
		denied := reviewAs(t, g.approver, requestID, "rejected")

		// Assert
		require.Equalf(t, http.StatusOK, denied.status, "denying: %s", apierr.Body(denied.body))
		post := expectAlert(t, sink)
		require.Equal(t, "com.infisical."+accessDeniedEvent, post.Type)
		require.Equal(t, requestID, post.Item)
	})

	t.Run("should post only to the policy the request falls under", func(t *testing.T) {
		t.Parallel()

		// Setup
		g := newGuarded(t)
		otherPolicyID := newPolicy(t, g.proj, policyFor(g.proj, "/other", userApprover(g.approver)))
		watched, _ := policyAlert(t, g, g.policyID, accessRequestedEvent)
		unwatched, _ := policyAlert(t, g, otherPolicyID, accessRequestedEvent)

		// Action
		openRequest(t, g.requester, g.proj, guardedPath, nil)

		// Assert
		expectAlert(t, watched)
		unwatched.ExpectNoEvent[webhook.DeliveryReceived](t, nil)
	})

	t.Run("should not post a request to an alert watching only approvals", func(t *testing.T) {
		t.Parallel()

		// Setup
		g := newGuarded(t)
		requested, _ := policyAlert(t, g, g.policyID, accessRequestedEvent)
		approved, _ := policyAlert(t, g, g.policyID, accessApprovedEvent)

		// Action
		openRequest(t, g.requester, g.proj, guardedPath, nil)

		// Assert
		expectAlert(t, requested)
		approved.ExpectNoEvent[webhook.DeliveryReceived](t, nil)
	})
}

func TestAccessApprovalAlert_Manage(t *testing.T) {
	t.Parallel()

	t.Run("should delete a policy's alerts when the policy is deleted and keep another policy's", func(t *testing.T) {
		t.Parallel()

		// Setup
		g := newGuarded(t)
		otherPolicyID := newPolicy(t, g.proj, policyFor(g.proj, "/other", userApprover(g.approver)))
		_, reaped := policyAlert(t, g, g.policyID, accessRequestedEvent)
		_, kept := policyAlert(t, g, otherPolicyID, accessRequestedEvent)

		// Action
		res, err := g.tn.Admin.API.DeleteAccessApprovalPolicyWithResponse(t.Context(), g.policyID)

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, res.StatusCode(), "deleting the policy: %s", apierr.Body(res.Body))
		gone, err := g.tn.Admin.API.GetAlertByIdWithResponse(t.Context(), reaped)
		require.NoError(t, err)
		require.Equalf(t, http.StatusNotFound, gone.StatusCode(), "body: %s", apierr.Body(gone.Body))
		still, err := g.tn.Admin.API.GetAlertByIdWithResponse(t.Context(), kept)
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, still.StatusCode(), "body: %s", apierr.Body(still.Body))
	})

	t.Run("should refuse a requester who cannot edit approval policies creating an alert on the policy", func(t *testing.T) {
		t.Parallel()

		// Setup
		g := newGuarded(t)
		sink := fixture.NewWebhookSink(t, g.tn, webhook.Service)

		// Action
		res, err := g.requester.API.CreateAlertWithBodyWithResponse(t.Context(), "application/json",
			jsonBody(t, policyAlertBody(g, g.policyID, accessRequestedEvent, fixture.WebhookChannel(sink.URL))))

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusForbidden, res.StatusCode(), "body: %s", apierr.Body(res.Body))
		policyID, err := uuid.Parse(g.policyID)
		require.NoError(t, err)
		listed, err := g.tn.Admin.API.ListAlertsWithResponse(t.Context(), &api.ListAlertsParams{
			ResourceType: accessPolicyResource, ResourceId: &policyID, ProjectId: &g.proj.ID,
		})
		require.NoError(t, err)
		require.NotNilf(t, listed.JSON200, "listing alerts: %s", apierr.Body(listed.Body))
		require.Empty(t, listed.JSON200.Alerts)
	})
}
