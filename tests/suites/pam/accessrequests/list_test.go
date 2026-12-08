package accessrequests_test

import (
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func pendingMine(t *testing.T, p *harness.Principal) []uuid.UUID {
	t.Helper()
	res, err := p.API.ListPamAccessRequestsPendingMyApprovalWithResponse(t.Context(), &api.ListPamAccessRequestsPendingMyApprovalParams{})
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "listing requests pending my approval returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	ids := make([]uuid.UUID, 0, len(res.JSON200.Requests))
	for _, r := range res.JSON200.Requests {
		ids = append(ids, r.Id)
	}
	return ids
}

func pendingCount(t *testing.T, p *harness.Principal) *api.CountPamAccessRequestsPendingMyApprovalResponse {
	t.Helper()
	res, err := p.API.CountPamAccessRequestsPendingMyApprovalWithResponse(t.Context())
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "counting requests pending my approval returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	return res
}

func TestPamAccessRequest_List(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should show the approver the pending request and count it, and the requester nothing", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn)

		// Action
		requestID := g.request(t, g.requester, "1h")

		// Assert
		require.Equal(t, []uuid.UUID{requestID}, pendingMine(t, g.approver))
		count := pendingCount(t, g.approver).JSON200
		require.EqualValues(t, 1, count.PendingCount)
		require.True(t, count.IsApprover)
		require.Empty(t, pendingMine(t, g.requester))
		require.False(t, pendingCount(t, g.requester).JSON200.IsApprover)
	})

	t.Run("should drop the request from an approver removed from the folder", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn)
		g.request(t, g.requester, "1h")

		// Action
		res, err := tn.Admin.API.RemovePamFolderUserMemberWithResponse(t.Context(), g.folder.ID, g.approver.ID)

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, res.StatusCode(), "removing the approver: %s", apierr.Body(res.Body))
		require.Empty(t, pendingMine(t, g.approver))
		count := pendingCount(t, g.approver).JSON200
		require.Zero(t, count.PendingCount)
		require.False(t, count.IsApprover)
	})

	t.Run("should page through every request in the folder once, with the total on each page", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn)
		second := newMember(t, tn, g.folder, "second", roleConnector)
		third := newMember(t, tn, g.folder, "third", roleConnector)
		requested := []uuid.UUID{g.request(t, g.requester, "1h"), g.request(t, second, "1h"), g.request(t, third, "1h")}
		page := func(offset float32) ([]uuid.UUID, float32) {
			res, err := tn.Admin.API.ListPamAccessRequestsWithResponse(t.Context(), &api.ListPamAccessRequestsParams{
				FolderId: g.folder.ID, Offset: &offset, Limit: new(float32(2)),
			})
			require.NoError(t, err)
			require.NotNilf(t, res.JSON200, "listing access requests returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
			ids := []uuid.UUID{}
			for _, r := range res.JSON200.Requests {
				ids = append(ids, r.Id)
			}
			return ids, res.JSON200.TotalCount
		}

		// Action
		first, firstTotal := page(0)
		rest, restTotal := page(2)

		// Assert
		require.Len(t, first, 2)
		require.Len(t, rest, 1)
		require.ElementsMatch(t, requested, append(first, rest...))
		require.EqualValues(t, 3, firstTotal)
		require.EqualValues(t, 3, restTotal)
	})

	t.Run("should filter the folder's requests by status", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn)
		other := newMember(t, tn, g.folder, "other", roleConnector)
		approved := g.request(t, g.requester, "1h")
		mustApprove(t, g.approver, approved)
		g.request(t, other, "1h")

		// Action
		res, err := tn.Admin.API.ListPamAccessRequestsWithResponse(t.Context(), &api.ListPamAccessRequestsParams{FolderId: g.folder.ID, Status: new(statusApproved)})

		// Assert
		require.NoError(t, err)
		require.NotNilf(t, res.JSON200, "listing access requests returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
		require.EqualValues(t, 1, res.JSON200.TotalCount)
		require.Len(t, res.JSON200.Requests, 1)
		got := res.JSON200.Requests[0]
		require.Equal(t, approved, got.Id)
		require.Equal(t, g.account.Name, *got.AccountName)
		require.Equal(t, "active", *got.GrantStatus)
		require.Equal(t, 2, requestCount(t, tn, g.folder))
	})

	t.Run("should list the folder's requests through the generic route", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn)
		requestID := g.request(t, g.requester, "1h")

		// Action
		res, err := tn.Admin.API.ListPamAccessApprovalRequestsWithResponse(t.Context(), &api.ListPamAccessApprovalRequestsParams{
			Scope: api.ListPamAccessApprovalRequestsParamsScopePamFolder,
			Id:    g.folder.ID,
		})

		// Assert
		require.NoError(t, err)
		require.NotNilf(t, res.JSON200, "listing approval requests returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
		require.Len(t, res.JSON200.Requests, 1)
		require.Equal(t, requestID, res.JSON200.Requests[0].Id)
		require.Equal(t, statusPending, res.JSON200.Requests[0].Status)
	})

	t.Run("should forbid a connector from listing the folder's grants", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn)
		mustApprove(t, g.approver, g.request(t, g.requester, "1h"))

		// Action
		res, err := g.requester.API.ListPamAccessApprovalGrantsWithResponse(t.Context(), &api.ListPamAccessApprovalGrantsParams{
			Scope: api.ListPamAccessApprovalGrantsParamsScopePamFolder,
			Id:    g.folder.ID,
		})

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusForbidden, res.StatusCode())
		require.Equal(t, "User has insufficient privileges", apierr.Message(res.Body))
	})
}

func TestPamAccountApprovers_List(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should name the folder's approver to a requester", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn)

		// Action
		res, err := g.requester.API.ListPamAccountApproversWithResponse(t.Context(), g.account.ID, &api.ListPamAccountApproversParams{})

		// Assert
		require.NoError(t, err)
		require.NotNilf(t, res.JSON200, "listing approvers returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
		require.Len(t, res.JSON200.Steps, 1)
		require.EqualValues(t, 1, res.JSON200.Steps[0].RequiredApprovals)
		require.Len(t, res.JSON200.Steps[0].Approvers, 1)
		require.Equal(t, api.ListPamAccountApprovers200JSONResponseBodyStepsApproversTypeUser, res.JSON200.Steps[0].Approvers[0].Type)
		require.Contains(t, res.JSON200.Steps[0].Approvers[0].Name, g.approver.Name)
	})

	t.Run("should drop an approver removed from the folder from the account's approvers", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn)
		removed, err := tn.Admin.API.RemovePamFolderUserMemberWithResponse(t.Context(), g.folder.ID, g.approver.ID)
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, removed.StatusCode(), "removing the approver: %s", apierr.Body(removed.Body))

		// Action
		res, err := g.requester.API.ListPamAccountApproversWithResponse(t.Context(), g.account.ID, &api.ListPamAccountApproversParams{})

		// Assert
		require.NoError(t, err)
		require.NotNilf(t, res.JSON200, "listing approvers returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
		require.Len(t, res.JSON200.Steps, 1)
		require.Empty(t, res.JSON200.Steps[0].Approvers)
		require.Empty(t, approvalConfiguration(t, tn, g.folder).JSON200.Steps[0].Approvers)
	})

	t.Run("should forbid a folder member without launch access", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn)
		auditor := newMember(t, tn, g.folder, "auditor", roleAuditor)

		// Action
		res, err := auditor.API.ListPamAccountApproversWithResponse(t.Context(), g.account.ID, &api.ListPamAccountApproversParams{})

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusForbidden, res.StatusCode())
		require.Equal(t, "You are not a member of this pam-account.", apierr.Message(res.Body))
	})
}
