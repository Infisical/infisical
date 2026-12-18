package accessrequests_test

import (
	"net/http"
	"testing"
	"time"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/Infisical/infisical/tests/internal/spec"
	"github.com/Infisical/infisical/tests/internal/wait"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func TestPamAccessRequest_Review(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should forbid the requester from approving their own request even as a named approver", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn)
		setApprovers(t, tn, g.folder, g.approver.ID, g.requester.ID)
		requestID := g.request(t, g.requester, "1h")

		// Action
		res := approve(t, g.requester, requestID)

		// Assert
		require.Equal(t, http.StatusForbidden, res.StatusCode())
		require.Equal(t, "You cannot approve your own request", apierr.Message(res.Body))
		require.Equal(t, statusPending, g.status(t, requestID))
		require.Empty(t, g.grants(t))
	})

	t.Run("should forbid a folder admin the policy does not name from approving", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn)
		bystander := newMember(t, tn, g.folder, "bystander", roleAdmin)
		requestID := g.request(t, g.requester, "1h")

		// Action
		res := approve(t, bystander, requestID)

		// Assert
		require.Equal(t, http.StatusForbidden, res.StatusCode())
		require.Equal(t, "You are not an eligible approver for this step", apierr.Message(res.Body))
		require.Equal(t, statusPending, g.status(t, requestID))
		require.Empty(t, g.grants(t))
	})

	t.Run("should forbid an approver removed from the folder from approving and keep the request pending", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn)
		requestID := g.request(t, g.requester, "1h")
		removed, err := tn.Admin.API.RemovePamFolderUserMemberWithResponse(t.Context(), g.folder.ID, g.approver.ID)
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, removed.StatusCode(), "removing the approver: %s", apierr.Body(removed.Body))

		// Action
		res := approve(t, g.approver, requestID)

		// Assert
		require.Equal(t, http.StatusForbidden, res.StatusCode())
		require.Equal(t, "You are no longer an eligible approver for this folder", apierr.Message(res.Body))
		require.Equal(t, statusPending, g.status(t, requestID))
		require.Empty(t, g.grants(t))
	})

	t.Run("should forbid another organization's admin from approving and keep the request pending", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn)
		requestID := g.request(t, g.requester, "1h")
		other := h.NewTenant(t)

		// Action
		res := approve(t, other.Admin, requestID)

		// Assert
		require.Equal(t, http.StatusForbidden, res.StatusCode())
		require.Equal(t, "Your token is scoped to organization with ID "+other.OrgID.String()+", but this resource belongs to a different organization.", apierr.Message(res.Body))
		require.Equal(t, statusPending, g.status(t, requestID))
		require.Empty(t, g.grants(t))
	})

	t.Run("should let an approver who cannot use the account approve", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn)
		auditor := newMember(t, tn, g.folder, "auditor", roleAuditor)
		setApprovers(t, tn, g.folder, auditor.ID)
		requestID := g.request(t, g.requester, "1h")

		// Action
		res := approve(t, auditor, requestID)

		// Assert
		require.Equalf(t, http.StatusOK, res.StatusCode(), "approving: %s", apierr.Body(res.Body))
		require.Equal(t, statusApproved, g.status(t, requestID))
		require.Equal(t, "active", g.grantFor(t, requestID).Status)
	})

	t.Run("should forbid an approver added after the request was filed from approving it", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn)
		requestID := g.request(t, g.requester, "1h")
		late := newMember(t, tn, g.folder, "late", roleAdmin)
		setApprovers(t, tn, g.folder, g.approver.ID, late.ID)

		// Action
		res := approve(t, late, requestID)

		// Assert
		require.Equal(t, http.StatusForbidden, res.StatusCode())
		require.Equal(t, "You are not an eligible approver for this step", apierr.Message(res.Body))
		require.Equal(t, statusPending, g.status(t, requestID))
		require.Empty(t, g.grants(t))
	})

	t.Run("should refuse approving a request whose account moved to another folder", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn)
		requestID := g.request(t, g.requester, "1h")
		moved, err := tn.Admin.API.UpdatePostgresPamAccountWithBodyWithResponse(t.Context(), g.account.ID, "application/json",
			pam.JSONBody(t, map[string]any{"folderId": pam.NewFolder(t, tn).ID}))
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, moved.StatusCode(), "moving the account: %s", apierr.Body(moved.Body))

		// Action
		res := approve(t, g.approver, requestID)

		// Assert
		require.Equal(t, http.StatusBadRequest, res.StatusCode())
		require.Equal(t, "This request is no longer valid because the account has moved or been removed", apierr.Message(res.Body))
		require.Equal(t, statusPending, g.status(t, requestID))
		require.Empty(t, g.grants(t))
	})

	t.Run("should cancel a pending request when its account is deleted", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn)
		requestID := g.request(t, g.requester, "1h")

		// Action
		res, err := tn.Admin.API.DeletePostgresPamAccountWithResponse(t.Context(), g.account.ID)

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, res.StatusCode(), "deleting the account: %s", apierr.Body(res.Body))
		require.Equal(t, statusCancelled, g.status(t, requestID))
	})

	t.Run("should refuse approving a request that was already rejected and grant nothing", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn)
		requestID := g.request(t, g.requester, "1h")
		rejected, err := g.approver.API.RejectPamAccessApprovalRequestWithResponse(t.Context(), requestID, api.RejectPamAccessApprovalRequestJSONRequestBody{})
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, rejected.StatusCode(), "rejecting: %s", apierr.Body(rejected.Body))

		// Action
		res := approve(t, g.approver, requestID)

		// Assert
		require.Equal(t, http.StatusBadRequest, res.StatusCode())
		require.Equal(t, "Request is not pending", apierr.Message(res.Body))
		require.Equal(t, statusRejected, g.status(t, requestID))
		require.Empty(t, g.grants(t))
	})

	t.Run("should refuse approving a request past its lifetime and record it expired", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `requestDuration accepts no less than a minute, so the test waits that minute out. The
			cleanup job runs hourly, so approve is what finds the request overdue and expires it.`)

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn)
		created, err := g.requester.API.CreatePamAccessApprovalRequestWithBodyWithResponse(t.Context(), "application/json", pam.JSONBody(t, map[string]any{
			"scope":           "pam-folder",
			"scopeId":         g.folder.ID,
			"justification":   "investigating an incident",
			"requestDuration": "1m",
			"requestData":     map[string]any{"accountId": g.account.ID, "folderId": g.folder.ID, "duration": "1h"},
		}))
		require.NoError(t, err)
		require.NotNilf(t, created.JSON200, "requesting access returned %d: %s", created.StatusCode(), apierr.Body(created.Body))
		require.NotNil(t, created.JSON200.Request.ExpiresAt)
		requestID, expiresAt := created.JSON200.Request.Id, *created.JSON200.Request.ExpiresAt
		// The instance's own clock decides expiry, so wait on the Date it answers with rather than this host's.
		wait.Until(t, "the instance's clock to pass the request's expiry", func() bool {
			read, err := tn.Admin.API.GetPamAccessApprovalRequestWithResponse(t.Context(), requestID)
			require.NoError(t, err)
			now, err := http.ParseTime(read.HTTPResponse.Header.Get("Date"))
			require.NoError(t, err)
			return now.After(expiresAt.Add(time.Second))
		}, wait.Timeout(time.Until(expiresAt)+30*time.Second), wait.Interval(time.Second))

		// Action
		res := approve(t, g.approver, requestID)

		// Assert
		require.Equalf(t, http.StatusBadRequest, res.StatusCode(), "approving the overdue request: %s", apierr.Body(res.Body))
		require.Equal(t, "Request has expired", apierr.Message(res.Body))
		require.Equal(t, "expired", g.status(t, requestID))
		require.Empty(t, g.grants(t))
	})

	t.Run("should forbid anyone but the requester from cancelling and keep the request pending", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn)
		requestID := g.request(t, g.requester, "1h")

		// Action
		res, err := g.approver.API.CancelPamAccessApprovalRequestWithResponse(t.Context(), requestID)

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusForbidden, res.StatusCode())
		require.Equal(t, "You are not the requester of this request", apierr.Message(res.Body))
		require.Equal(t, statusPending, g.status(t, requestID))
	})
}

func TestPamAccessRequest_Steps(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	newTwoStep := func(t *testing.T, tn *harness.Tenant) (gated, *harness.Principal) {
		t.Helper()
		g := newGated(t, tn, withoutApprovalConfiguration())
		second := newMember(t, tn, g.folder, "second", roleAdmin)
		mustCreatePolicy(t, tn.Admin, policyBody(g.folder, "policy-"+id.Short(), "7d", []uuid.UUID{g.approver.ID}, []uuid.UUID{second.ID}))
		return g, second
	}

	t.Run("should keep the request pending on the second step with no grant after the first approval", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g, _ := newTwoStep(t, tn)
		requestID := g.request(t, g.requester, "1h")

		// Action
		res := approve(t, g.approver, requestID)

		// Assert
		require.Equalf(t, http.StatusOK, res.StatusCode(), "approving the first step: %s", apierr.Body(res.Body))
		got := approvalRequest(t, tn.Admin, requestID).JSON200.Request
		require.Equal(t, statusPending, got.Status)
		require.EqualValues(t, 2, got.CurrentStep)
		require.Empty(t, g.grants(t))
		g.requireRefused(t, g.requester)
	})

	t.Run("should grant access once every step approves", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g, second := newTwoStep(t, tn)
		requestID := g.request(t, g.requester, "1h")
		mustApprove(t, g.approver, requestID)

		// Action
		res := approve(t, second, requestID)

		// Assert
		require.Equalf(t, http.StatusOK, res.StatusCode(), "approving the second step: %s", apierr.Body(res.Body))
		require.Equal(t, statusApproved, g.status(t, requestID))
		require.Equal(t, "active", g.grantFor(t, requestID).Status)
	})

	t.Run("should forbid the second-step approver from approving the first step", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g, second := newTwoStep(t, tn)
		requestID := g.request(t, g.requester, "1h")

		// Action
		res := approve(t, second, requestID)

		// Assert
		require.Equal(t, http.StatusForbidden, res.StatusCode())
		require.Equal(t, "You are not an eligible approver for this step", apierr.Message(res.Body))
		require.EqualValues(t, 1, approvalRequest(t, tn.Admin, requestID).JSON200.Request.CurrentStep)
		require.Empty(t, g.grants(t))
	})
}
