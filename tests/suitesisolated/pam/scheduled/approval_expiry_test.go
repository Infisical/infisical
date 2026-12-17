package scheduled_test

import (
	"context"
	"net/http"
	"testing"
	"time"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/spec"
	"github.com/Infisical/infisical/tests/internal/wait"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

// gatedAccount is a PAM account whose folder holds access requests for the approver.
type gatedAccount struct {
	tn       *harness.Tenant
	folder   pam.Folder
	account  pam.Account
	approver *harness.Principal
}

func newGatedAccount(t *testing.T, h *harness.Stack) gatedAccount {
	t.Helper()
	tn := h.NewTenant(t)
	folder := pam.NewFolder(t, tn)
	tmpl := pam.NewTemplate(t, tn, pam.NewOfflineGateway(t, tn), pam.WithPolicies(map[string]any{"requires-approval": true}))
	account := pam.NewAccount(t, tn, fixture.OpenPostgresTarget(t, tn), folder, tmpl)
	approver := pam.NewFolderUser(t, tn, folder, api.AddPamFolderUserMemberJSONBodyRoleAdmin)
	pam.SetApprovers(t, tn, folder, []*harness.Principal{approver})
	return gatedAccount{tn: tn, folder: folder, account: account, approver: approver}
}

// request opens an access request through the generic approvals route, which is the one
// that takes requestDuration, the request's own lifetime. Nil leaves the request open
// until someone decides it.
func (g gatedAccount) request(t *testing.T, requester *harness.Principal, requestDuration *string) (uuid.UUID, *time.Time) {
	t.Helper()
	body := map[string]any{
		"scope":         "pam-folder",
		"scopeId":       g.folder.ID,
		"justification": "investigating an incident",
		"requestData":   map[string]any{"accountId": g.account.ID, "folderId": g.folder.ID, "duration": "1h"},
	}
	if requestDuration != nil {
		body["requestDuration"] = *requestDuration
	}
	res, err := requester.API.CreatePamAccessApprovalRequestWithBodyWithResponse(t.Context(), "application/json", pam.JSONBody(t, body))
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "requesting access returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	return res.JSON200.Request.Id, res.JSON200.Request.ExpiresAt
}

func (g gatedAccount) status(ctx context.Context, t *testing.T, requestID uuid.UUID) string {
	t.Helper()
	res, err := g.tn.Admin.API.GetPamAccessApprovalRequestWithResponse(ctx, requestID)
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "reading the approval request returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	return res.JSON200.Request.Status
}

func TestApprovalRequestExpiryJob(t *testing.T) {
	h := harness.From(t)

	t.Run("should expire a pending request once its lifetime passes and leave one without a lifetime pending", func(t *testing.T) {
		spec.Why(t, `requestDuration accepts no less than a minute, so the test waits out that minute.
			Reading a request never expires it; only approve, reject and this job write the status.`)

		// Setup
		g := newGatedAccount(t, h)
		expiring := pam.NewFolderUser(t, g.tn, g.folder, api.AddPamFolderUserMemberJSONBodyRoleConnector)
		lasting := pam.NewFolderUser(t, g.tn, g.folder, api.AddPamFolderUserMemberJSONBodyRoleConnector)
		expiringID, expiresAt := g.request(t, expiring, new("1m"))
		require.NotNil(t, expiresAt)
		lastingID, noExpiry := g.request(t, lasting, nil)
		require.Nil(t, noExpiry)
		runJob(t, h, api.TriggerAdminCronJobParamsJobNameFrequentResourceCleanup)
		require.Equal(t, "pending", g.status(t.Context(), t, expiringID), "the job expired a request before its expiry")

		// Action
		_, err := wait.For(t.Context(), func(ctx context.Context) (struct{}, bool, error) {
			if time.Now().Before(*expiresAt) {
				return struct{}{}, false, nil
			}
			runJob(t, h, api.TriggerAdminCronJobParamsJobNameFrequentResourceCleanup)
			return struct{}{}, g.status(ctx, t, expiringID) == "expired", nil
		}, wait.Timeout(time.Until(*expiresAt)+30*time.Second), wait.Interval(2*time.Second))

		// Assert
		require.NoError(t, err, "the request was not expired by the job")
		require.Equal(t, "pending", g.status(t.Context(), t, lastingID))
		late, err := g.approver.API.ApprovePamAccessApprovalRequestWithResponse(t.Context(), expiringID, api.ApprovePamAccessApprovalRequestJSONRequestBody{})
		require.NoError(t, err)
		require.Equalf(t, http.StatusBadRequest, late.StatusCode(), "approving the expired request: %s", apierr.Body(late.Body))
		require.Equal(t, "Request has expired", apierr.Message(late.Body))
		require.Equal(t, "expired", g.status(t.Context(), t, expiringID))
	})
}
