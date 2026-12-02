package accessrequests_test

import (
	"net/http"
	"testing"
	"time"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fakes/webhook"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/infra/fakenet"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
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
	sink := fixture.NewWebhookSink(t, tn, webhook.Service)
	fixture.NewAlert(t, tn.Admin, map[string]any{
		"name": "access-" + id.Short(), "resourceType": pamFolderAlertResource, "resourceId": folder.ID.String(),
		"eventType": eventType, "channels": []map[string]any{fixture.WebhookChannel(sink.URL)},
	})
	return sink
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
