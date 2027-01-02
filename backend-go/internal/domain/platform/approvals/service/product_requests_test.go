package service_test

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/approvals/models"
	"github.com/infisical/api/internal/domain/platform/approvals/service"
)

func (h *harness) productInput(t *testing.T) *service.ProductRequestInput {
	t.Helper()
	policy, err := h.svc.CreatePolicy(t.Context(), h.admin, fakeType, h.input())
	require.NoError(t, err)
	requester := uuid.NewString()
	return &service.ProductRequestInput{
		ProjectID: h.projectID, OrganizationID: h.admin.OrgID.String(),
		Policy:    models.RequestPolicy{ID: policy.ID(), Type: fakeType, Steps: policy.Steps()},
		Requester: models.Requester{UserID: &requester, Name: "requester"}, Payload: json.RawMessage(`{"signerId":"s"}`),
	}
}

func TestChangePolicy_ReplacesStepsAndConstraints(t *testing.T) {
	h := newHarness(t)
	in := h.productInput(t)
	steps := []models.PolicyStep{{RequiredApprovals: 1, Approvers: []models.Approver{models.GroupApprover(uuid.NewString())}}}

	require.NoError(t, h.svc.ChangePolicy(t.Context(), in.Policy.ID, steps, json.RawMessage(`{"maxSignings":3}`)))
	policy, err := h.stores.Policies.FindByID(t.Context(), in.Policy.ID)
	require.NoError(t, err)
	require.Equal(t, steps[0].Approvers, policy.Steps()[0].Approvers)
	require.JSONEq(t, `{"maxSignings":3}`, string(policy.Constraints()))
}

func TestChangePolicy_RefusesStepThatCannotCompleteAndKeepsPolicy(t *testing.T) {
	h := newHarness(t)
	in := h.productInput(t)
	steps := []models.PolicyStep{{RequiredApprovals: 2, Approvers: []models.Approver{models.UserApprover(h.approver)}}}

	err := h.svc.ChangePolicy(t.Context(), in.Policy.ID, steps, json.RawMessage(`{}`))
	require.Error(t, err)
	policy, err := h.stores.Policies.FindByID(t.Context(), in.Policy.ID)
	require.NoError(t, err)
	require.Equal(t, 1, policy.Steps()[0].RequiredApprovals)

	requireError(t, h.svc.ChangePolicy(t.Context(), uuid.NewString(), nil, json.RawMessage(`{}`)), 404, "Policy not found")
}

func TestOpenRequestFromPolicy_OpensPendingRequestOnThePolicySteps(t *testing.T) {
	h := newHarness(t)
	in := h.productInput(t)

	request, err := h.svc.OpenRequestFromPolicy(t.Context(), in)
	require.NoError(t, err)
	require.True(t, request.IsPending())
	require.Len(t, request.Record().Steps, 1)
	stored, err := h.stores.Requests.FindByID(t.Context(), request.ID())
	require.NoError(t, err)
	require.NotNil(t, stored)
}

func TestPreApprove_RecordsApprovedRequestWithGrant(t *testing.T) {
	h := newHarness(t)
	in := h.productInput(t)
	expires := time.Now().Add(time.Hour)

	request, grant, err := h.svc.PreApprove(t.Context(), in, service.GrantSpec{Attributes: json.RawMessage(`{"signerId":"s"}`), ExpiresAt: &expires})
	require.NoError(t, err)
	require.Equal(t, models.RequestStatusApproved, request.Status())
	require.Empty(t, request.Record().Steps)
	require.Equal(t, models.GrantStatusActive, grant.Status())
	require.Equal(t, request.ID(), *grant.Record().RequestID)
}

func TestPreApprove_RefusesTwoRequestersAndStoresNothing(t *testing.T) {
	h := newHarness(t)
	in := h.productInput(t)
	identity := uuid.NewString()
	in.Requester.MachineIdentityID = &identity

	_, _, err := h.svc.PreApprove(t.Context(), in, service.GrantSpec{Attributes: json.RawMessage(`{}`)})
	require.Error(t, err)
	requests, err := h.stores.Requests.ListPendingByPolicyForUpdate(t.Context(), in.Policy.ID)
	require.NoError(t, err)
	require.Empty(t, requests)
}
