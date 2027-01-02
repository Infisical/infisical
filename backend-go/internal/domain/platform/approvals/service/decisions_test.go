package service_test

import (
	"context"
	"encoding/json"
	"errors"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/approvals/models"
	"github.com/infisical/api/internal/domain/platform/approvals/service"
	"github.com/infisical/api/internal/domain/platform/approvals/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func prepareGrant(context.Context, *models.Request, *string) (service.GrantSpec, error) {
	return service.GrantSpec{Attributes: json.RawMessage(`{"resource":"one"}`)}, nil
}

func TestApproveRequest_AdvancesStepThenIssuesGrant(t *testing.T) {
	h := newHarness(t)
	prepareCalls := 0
	registerPolicy(t, h, &service.Type{
		PrepareGrant: func(ctx context.Context, r *models.Request, reason *string) (service.GrantSpec, error) {
			prepareCalls++
			return prepareGrant(ctx, r, reason)
		},
	}, func(in *service.CreatePolicyInput) { in.Steps = append(in.Steps, in.Steps[0]) })
	r := createRequest(t, h)
	first, err := h.svc.ApproveRequest(t.Context(), approver(h), fakeType, r.ID(), nil)
	require.NoError(t, err)
	require.Equal(t, 2, first.Request.CurrentStepNumber())
	require.Nil(t, first.Grant)
	require.Zero(t, prepareCalls)
	second, err := h.svc.ApproveRequest(t.Context(), approver(h), fakeType, r.ID(), nil)
	require.NoError(t, err)
	require.Equal(t, models.RequestStatusApproved, second.Request.Status())
	require.Equal(t, 1, prepareCalls)
	require.Equal(t, second.Grant.Record(), matchingGrant(t, h, r).Record())
}

func TestApproveRequest_GrantHookFailureRollsBack(t *testing.T) {
	h := newHarness(t)
	refusal := errors.New("cannot grant access")
	registerPolicy(t, h, &service.Type{
		PrepareGrant:   prepareGrant,
		ApplyGrantInTx: func(context.Context, *pgtx.Tx, *models.Request, *models.Grant) error { return refusal },
	}, nil)
	r := createRequest(t, h)
	_, err := h.svc.ApproveRequest(t.Context(), approver(h), fakeType, r.ID(), nil)
	require.ErrorIs(t, err, refusal)
	fresh, err := h.stores.Requests.FindByID(t.Context(), r.ID())
	require.NoError(t, err)
	require.Equal(t, r.Record(), fresh.Record())
	grants, err := h.stores.Grants.ListByRequestIDs(t.Context(), []string{r.ID()})
	require.NoError(t, err)
	require.Empty(t, grants)
}

func TestApproveRequest_RetriesWhenApprovalCompletesAfterPreflight(t *testing.T) {
	h := newHarness(t)
	prepareCalls := 0
	injected := false
	registerPolicy(t, h, &service.Type{
		PrepareGrant: func(ctx context.Context, r *models.Request, reason *string) (service.GrantSpec, error) {
			prepareCalls++
			return prepareGrant(ctx, r, reason)
		},
		ValidateRequest: func(ctx context.Context, r *models.Request) error {
			if injected {
				return nil
			}
			injected = true
			other, err := h.stores.Requests.FindByID(ctx, r.ID())
			if err != nil {
				return err
			}
			if _, err := other.Approve(models.NewApproverIdentity(h.admin.ActorID.String(), nil), nil, time.Now()); err != nil {
				return err
			}
			_, err = h.stores.Requests.Save(ctx, other)
			return err
		},
	}, func(in *service.CreatePolicyInput) {
		h.project.members = append(h.project.members, h.admin.ActorID.String())
		in.Steps[0].RequiredApprovals = 2
		in.Steps[0].Approvers = append(in.Steps[0].Approvers, models.UserApprover(h.admin.ActorID.String()))
	})
	r := createRequest(t, h)
	decision, err := h.svc.ApproveRequest(t.Context(), approver(h), fakeType, r.ID(), nil)
	require.NoError(t, err)
	require.Equal(t, models.RequestStatusApproved, decision.Request.Status())
	require.Len(t, decision.Request.Steps()[0].Approvals, 2)
	require.Equal(t, 1, prepareCalls)
	require.Equal(t, decision.Grant.ID(), matchingGrant(t, h, r).ID())
}

func TestApproveRequest_ActionRunsOnlyAfterCommit(t *testing.T) {
	h := newHarness(t)
	run := false
	registerPolicy(t, h, &service.Type{
		RunAfterCommit: func(ctx context.Context, _ *auth.Identity, r *models.Request) error {
			fresh, err := h.stores.Requests.FindByID(ctx, r.ID())
			require.NoError(t, err)
			require.Equal(t, models.RequestStatusApproved, fresh.Status())
			run = true
			return nil
		},
	}, nil)
	r := createRequest(t, h)
	decision, err := h.svc.ApproveRequest(t.Context(), approver(h), fakeType, r.ID(), nil)
	require.NoError(t, err)
	require.Nil(t, decision.Grant)
	require.True(t, run)
}

func TestRejectRequest_OnlyNamedReviewerOrAllowedRequester(t *testing.T) {
	h := newHarness(t)
	rejected := false
	registerPolicy(t, h, &service.Type{RequesterCanReject: true, OnRejected: func(context.Context, *models.Request) error {
		rejected = true
		return nil
	}}, nil)
	r := createRequest(t, h)
	outsider := *h.outsider
	outsider.OrgID = h.admin.OrgID
	_, err := h.svc.RejectRequest(t.Context(), &outsider, fakeType, r.ID(), nil)
	requireError(t, err, 403, "You are not an eligible approver for this step")
	fresh, err := h.stores.Requests.FindByID(t.Context(), r.ID())
	require.NoError(t, err)
	require.Equal(t, r.Record(), fresh.Record())
	require.False(t, rejected)
	result, err := h.svc.RejectRequest(t.Context(), h.admin, fakeType, r.ID(), nil)
	require.NoError(t, err)
	require.Equal(t, models.RequestStatusRejected, result.Status())
	require.True(t, rejected)
}

func TestBreakGlassRequest_OnlyEligibleRequesterWithReason(t *testing.T) {
	h := newHarness(t)
	registerPolicy(t, h, &service.Type{PrepareGrant: prepareGrant, SupportsBreakGlass: true},
		func(in *service.CreatePolicyInput) { in.EnforcementLevel = models.EnforcementSoft })
	r := createRequest(t, h)
	_, err := h.svc.BreakGlassRequest(t.Context(), approver(h), fakeType, r.ID(), "Emergency restore")
	requireError(t, err, 403, "You are not permitted to bypass approval on this request")
	_, err = h.svc.BreakGlassRequest(t.Context(), h.admin, fakeType, r.ID(), "short")
	requireError(t, err, 400, "A bypass reason of at least 10 characters is required to bypass approvals")
	fresh, err := h.stores.Requests.FindByID(t.Context(), r.ID())
	require.NoError(t, err)
	require.Equal(t, r.Record(), fresh.Record())
	grants, err := h.stores.Grants.List(t.Context(), store.GrantFilter{Type: fakeType, ProjectID: r.ProjectID()})
	require.NoError(t, err)
	require.Empty(t, grants)

	view, err := h.svc.GetRequest(t.Context(), h.admin, fakeType, r.ID())
	require.NoError(t, err)
	require.True(t, view.CanBreakGlass)
	result, err := h.svc.BreakGlassRequest(t.Context(), h.admin, fakeType, r.ID(), " Emergency restore ")
	require.NoError(t, err)
	require.Equal(t, 1, result.BypassedApproverCount)
	require.True(t, result.Grant.Record().IsBreakGlass)
	require.Equal(t, "Emergency restore", *result.Grant.Record().BypassReason)
	view, err = h.svc.GetRequest(t.Context(), h.admin, fakeType, r.ID())
	require.NoError(t, err)
	require.False(t, view.CanBreakGlass)
	require.True(t, view.IsBreakGlass)
}
