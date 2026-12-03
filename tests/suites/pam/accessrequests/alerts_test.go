package accessrequests_test

import (
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fakes/smtp"
	"github.com/Infisical/infisical/tests/fakes/webhook"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/infra/fakenet"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

const (
	alertDispatch          = 30 * time.Second
	accessRequestedEvent   = "pam.folder.access-requested"
	accessApprovedEvent    = "pam.folder.access-request-approved"
	accessDeniedEvent      = "pam.folder.access-request-denied"
	pamFolderAlertResource = "pam.folder"
)

// folderAlert alerts on one folder's access request event by posting to a fresh webhook.
func folderAlert(t *testing.T, tn *harness.Tenant, folder pam.Folder, eventType string) *fixture.WebhookSink {
	t.Helper()
	sink, _ := folderAlertWithID(t, tn, folder, eventType)
	return sink
}

func folderAlertWithID(t *testing.T, tn *harness.Tenant, folder pam.Folder, eventType string) (*fixture.WebhookSink, uuid.UUID) {
	t.Helper()
	sink := fixture.NewWebhookSink(t, tn, webhook.Service)
	alertID := fixture.NewAlert(t, tn.Admin, folderAlertBody(folder, eventType, fixture.WebhookChannel(sink.URL)))
	return sink, alertID
}

func folderAlertBody(folder pam.Folder, eventType string, channels ...map[string]any) map[string]any {
	return map[string]any{
		"name": "access-" + id.Short(), "resourceType": pamFolderAlertResource, "resourceId": folder.ID.String(),
		"eventType": eventType, "channels": channels,
	}
}

func alertStatus(t *testing.T, p *harness.Principal, alertID uuid.UUID) (int, []byte) {
	t.Helper()
	res, err := p.API.GetAlertByIdWithResponse(t.Context(), alertID)
	require.NoError(t, err)
	return res.StatusCode(), res.Body
}

func TestPamFolderAlert_Delivery(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should post the account and folder when access to an account in the folder is requested", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn)
		sink := folderAlert(t, tn, g.folder, accessRequestedEvent)

		// Action
		g.request(t, g.requester, "1h")

		// Assert
		posted := sink.ExpectEvent[webhook.DeliveryReceived](t, nil, fakenet.Within(alertDispatch))
		require.Contains(t, posted.Body, g.account.Name)
		require.Contains(t, posted.Body, g.folder.Name)
	})

	t.Run("should post when a request is approved, and say so", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn)
		sink := folderAlert(t, tn, g.folder, accessApprovedEvent)
		requestID := g.request(t, g.requester, "1h")

		// Action
		mustApprove(t, g.approver, requestID)

		// Assert
		posted := sink.ExpectEvent[webhook.DeliveryReceived](t, nil, fakenet.Within(alertDispatch))
		require.Contains(t, posted.Body, g.account.Name)
		require.Contains(t, posted.Body, "approved")
	})

	t.Run("should post when a request is denied, and say so", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn)
		sink := folderAlert(t, tn, g.folder, accessDeniedEvent)
		requestID := g.request(t, g.requester, "1h")

		// Action
		res, err := g.approver.API.RejectPamAccessApprovalRequestWithResponse(t.Context(), requestID, api.RejectPamAccessApprovalRequestJSONRequestBody{})

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, res.StatusCode(), "rejecting: %s", apierr.Body(res.Body))
		posted := sink.ExpectEvent[webhook.DeliveryReceived](t, nil, fakenet.Within(alertDispatch))
		require.Contains(t, posted.Body, g.account.Name)
		require.Contains(t, posted.Body, "denied")
	})

	t.Run("should post only to the folder the request is in", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn)
		watched := folderAlert(t, tn, g.folder, accessRequestedEvent)
		unwatched := folderAlert(t, tn, pam.NewFolder(t, tn), accessRequestedEvent)

		// Action
		g.request(t, g.requester, "1h")

		// Assert
		watched.ExpectEvent[webhook.DeliveryReceived](t, nil, fakenet.Within(alertDispatch))
		unwatched.ExpectNoEvent[webhook.DeliveryReceived](t, nil)
	})

	t.Run("should not post a request to an alert watching only approvals", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn)
		requested := folderAlert(t, tn, g.folder, accessRequestedEvent)
		approved := folderAlert(t, tn, g.folder, accessApprovedEvent)

		// Action
		g.request(t, g.requester, "1h")

		// Assert
		requested.ExpectEvent[webhook.DeliveryReceived](t, nil, fakenet.Within(alertDispatch))
		approved.ExpectNoEvent[webhook.DeliveryReceived](t, nil)
	})
}

func TestPamFolderAlert_Channels(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should email the alert's recipient and post to Slack when access is requested", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn)
		slack := fixture.NewWebhookSink(t, tn, webhook.Slack)
		fixture.NewAlert(t, tn.Admin, folderAlertBody(g.folder, accessRequestedEvent,
			map[string]any{"name": "mail", "channelType": "email", "config": map[string]any{},
				"recipients": []map[string]any{{"principalType": "user", "principalId": tn.Admin.ID.String()}}},
			map[string]any{"name": "slack", "channelType": "slack", "config": map[string]any{"webhookUrl": slack.URL}},
		))
		inbox := tn.Mail(t)

		// Action
		g.request(t, g.requester, "1h")

		// Assert
		posted := slack.ExpectEvent[webhook.DeliveryReceived](t, nil, fakenet.Within(alertDispatch))
		require.Contains(t, posted.Body, g.account.Name)
		mailed := inbox.ExpectEvent[smtp.MessageReceived](t, func(e smtp.MessageReceived) bool {
			return e.Recipient == strings.ToLower(tn.Admin.Email) && strings.Contains(e.Message.Body, g.account.Name)
		}, fakenet.Within(alertDispatch))
		require.Contains(t, mailed.Message.Body, g.folder.Name)
	})
}

func TestPamFolderAlert_Manage(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should delete a folder's alerts when the folder is deleted", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		folder, kept := pam.NewFolder(t, tn), pam.NewFolder(t, tn)
		_, reaped := folderAlertWithID(t, tn, folder, accessRequestedEvent)
		_, survivor := folderAlertWithID(t, tn, kept, accessRequestedEvent)

		// Action
		res, err := tn.Admin.API.DeletePamFolderWithResponse(t.Context(), folder.ID)

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, res.StatusCode(), "deleting the folder: %s", apierr.Body(res.Body))
		status, body := alertStatus(t, tn.Admin, reaped)
		require.Equalf(t, http.StatusNotFound, status, "body: %s", apierr.Body(body))
		status, body = alertStatus(t, tn.Admin, survivor)
		require.Equalf(t, http.StatusOK, status, "body: %s", apierr.Body(body))
	})

	t.Run("should refuse another organization's read, update and delete of a folder alert and keep it", func(t *testing.T) {
		t.Parallel()

		// Setup
		owner, other := h.NewTenant(t), h.NewTenant(t)
		_, alertID := folderAlertWithID(t, owner, pam.NewFolder(t, owner), accessRequestedEvent)
		res, err := owner.Admin.API.GetAlertByIdWithResponse(t.Context(), alertID)
		require.NoError(t, err)
		require.NotNilf(t, res.JSON200, "reading the alert: %s", apierr.Body(res.Body))
		name := res.JSON200.Alert.Name

		// Action
		readStatus, readBody := alertStatus(t, other.Admin, alertID)
		updated, err := other.Admin.API.UpdateAlertWithBodyWithResponse(t.Context(), alertID, "application/json", strings.NewReader(`{"name": "renamed"}`))
		require.NoError(t, err)
		deleted, err := other.Admin.API.DeleteAlertWithResponse(t.Context(), alertID)
		require.NoError(t, err)

		// Assert
		refused := []int{http.StatusForbidden, http.StatusNotFound}
		require.Containsf(t, refused, readStatus, "read answered: %s", apierr.Body(readBody))
		require.NotContains(t, string(readBody), name)
		require.Containsf(t, refused, updated.StatusCode(), "update answered: %s", apierr.Body(updated.Body))
		require.Containsf(t, refused, deleted.StatusCode(), "delete answered: %s", apierr.Body(deleted.Body))
		after, err := owner.Admin.API.GetAlertByIdWithResponse(t.Context(), alertID)
		require.NoError(t, err)
		require.NotNilf(t, after.JSON200, "the alert is gone: %s", apierr.Body(after.Body))
		require.Equal(t, name, after.JSON200.Alert.Name)
	})

	t.Run("should refuse a folder connector creating an alert on the folder", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn)
		sink := fixture.NewWebhookSink(t, tn, webhook.Service)

		// Action
		res, err := g.requester.API.CreateAlertWithBodyWithResponse(t.Context(), "application/json",
			pam.JSONBody(t, folderAlertBody(g.folder, accessRequestedEvent, fixture.WebhookChannel(sink.URL))))

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusForbidden, res.StatusCode(), "body: %s", apierr.Body(res.Body))
	})
}
