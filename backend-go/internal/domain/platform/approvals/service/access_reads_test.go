package service_test

import (
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/approvals/models"
	"github.com/infisical/api/internal/domain/platform/approvals/service"
)

func TestPendingForApprover(t *testing.T) {
	h := newHarness(t)
	registerPolicy(t, h, &service.Type{}, nil)
	request := createRequest(t, h)

	pending, err := h.svc.ListPendingForApprover(t.Context(), approver(h), fakeType, models.PolicyScopeProject, h.projectID, nil)
	require.NoError(t, err)
	require.Len(t, pending, 1)
	require.Equal(t, request.ID(), pending[0].Request.ID())
	require.Nil(t, pending[0].Grant)

	count, isApprover, err := h.svc.CountPendingForApprover(t.Context(), approver(h), fakeType, models.PolicyScopeProject, h.projectID)
	require.NoError(t, err)
	require.Equal(t, 1, count)
	require.True(t, isApprover)

	count, isApprover, err = h.svc.CountPendingForApprover(t.Context(), h.admin, fakeType, models.PolicyScopeProject, h.projectID)
	require.NoError(t, err)
	require.Zero(t, count)
	require.False(t, isApprover)
}

func TestListScopeRequests(t *testing.T) {
	h := newHarness(t)
	registerPolicy(t, h, &service.Type{}, nil)
	createRequest(t, h)
	createRequest(t, h)

	requests, total, err := h.svc.ListScopeRequests(t.Context(), h.admin, fakeType, models.PolicyScopeProject, h.projectID, nil, 0, 1)
	require.NoError(t, err)
	require.Equal(t, 2, total)
	require.Len(t, requests, 1)

	_, _, err = h.svc.ListScopeRequests(t.Context(), h.outsider, fakeType, models.PolicyScopeProject, h.projectID, nil, 0, 20)
	require.Error(t, err)
}

func TestGetApproverRoster(t *testing.T) {
	h := newHarness(t)
	registerPolicy(t, h, &service.Type{}, nil)

	roster, err := h.svc.GetApproverRoster(t.Context(), h.admin, fakeType, models.PolicyScopeProject, h.projectID, h.projectID, []byte(`{"resource":"one"}`))
	require.NoError(t, err)
	require.Len(t, roster.Steps, 1)
	require.Equal(t, 1, roster.Steps[0].RequiredApprovals)
	require.Equal(t, []models.Approver{models.UserApprover(h.approver)}, roster.Steps[0].Approvers)
	require.False(t, roster.AutoApprovalOnly)
}
