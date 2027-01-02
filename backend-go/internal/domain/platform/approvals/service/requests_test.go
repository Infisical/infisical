package service_test

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/approvals/models"
	"github.com/infisical/api/internal/domain/platform/approvals/service"
	"github.com/infisical/api/internal/domain/platform/approvals/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func requestInput(h *harness) *service.CreateRequestInput {
	return &service.CreateRequestInput{
		ScopeInput:    service.ScopeInput{Scope: models.PolicyScopeProject, ScopeID: h.projectID},
		RequesterName: "Requester", RequesterEmail: "requester@example.org", RequestData: json.RawMessage(`{"resource":"one"}`),
	}
}

func registerPolicy(t *testing.T, h *harness, typ *service.Type, edit func(*service.CreatePolicyInput)) *models.Policy {
	t.Helper()
	var policy *models.Policy
	typ.Name, typ.ProjectWide = fakeType, true
	typ.MatchPolicy = func(context.Context, string, json.RawMessage) (*models.Policy, error) { return policy, nil }
	h.svc.RegisterType(typ)
	input := h.input()
	if edit != nil {
		edit(&input)
	}
	var err error
	policy, err = h.svc.CreatePolicy(t.Context(), h.admin, fakeType, input)
	require.NoError(t, err)
	return policy
}

func createRequest(t *testing.T, h *harness) *models.Request {
	t.Helper()
	request, err := h.svc.CreateRequest(t.Context(), h.admin, fakeType, requestInput(h))
	require.NoError(t, err)
	return request
}

func approver(h *harness) *auth.Identity {
	return &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.MustParse(h.approver), OrgID: h.admin.OrgID}
}

func TestCreateRequest_NoMatchLeavesStoreEmpty(t *testing.T) {
	h := newHarness(t)
	h.svc.RegisterType(&service.Type{Name: fakeType, ProjectWide: true,
		MatchPolicy: func(context.Context, string, json.RawMessage) (*models.Policy, error) { return nil, nil },
	})
	_, err := h.svc.CreateRequest(t.Context(), h.admin, fakeType, requestInput(h))
	requireError(t, err, 403, "No policies match the requested resource, you can access it without a request")
	requests, _, err := h.svc.ListRequests(t.Context(), h.admin, fakeType, requestInput(h).ScopeInput)
	require.NoError(t, err)
	require.Empty(t, requests)
	match, err := h.svc.CheckPolicyMatch(t.Context(), h.admin, fakeType, h.projectID, nil)
	require.NoError(t, err)
	require.Equal(t, service.PolicyMatch{}, match)
}

func TestCreateRequest_SnapshotsPolicyAndSignals(t *testing.T) {
	h := newHarness(t)
	var events []service.RequestEvent
	typ := service.Type{EmitRequestEvent: func(_ context.Context, tx *pgtx.Tx, event service.RequestEvent, _ *models.Request) error {
		tx.AfterCommit(func(context.Context) { events = append(events, event) })
		return nil
	}}
	policy := registerPolicy(t, h, &typ, nil)
	r := createRequest(t, h)
	require.Equal(t, models.RequestStatusPending, r.Status())
	require.Equal(t, policy.ID(), *r.PolicyID())
	require.Equal(t, []models.Approver{models.UserApprover(h.approver)}, r.FirstStepApprovers())
	require.Equal(t, []service.RequestEvent{service.RequestRequested}, events)
}

func TestGetRequest_ReviewAndListVisibility(t *testing.T) {
	h := newHarness(t)
	registerPolicy(t, h, &service.Type{}, nil)
	r := createRequest(t, h)
	view, err := h.svc.GetRequest(t.Context(), approver(h), fakeType, r.ID())
	require.NoError(t, err)
	require.True(t, *view.CanReview)
	view, err = h.svc.GetRequest(t.Context(), h.admin, fakeType, r.ID())
	require.NoError(t, err)
	require.False(t, *view.CanReview)

	scoped := approver(h)
	scoped.OAuthScopes = []string{"read"}
	view, err = h.svc.GetRequest(t.Context(), scoped, fakeType, r.ID())
	require.NoError(t, err)
	require.False(t, *view.CanReview)

	outsider := *h.outsider
	outsider.OrgID = h.admin.OrgID
	_, err = h.svc.GetRequest(t.Context(), &outsider, fakeType, r.ID())
	requireError(t, err, 403, "User has insufficient privileges")
	views, _, err := h.svc.ListRequests(t.Context(), &outsider, fakeType, requestInput(h).ScopeInput)
	require.NoError(t, err)
	require.Empty(t, views)
	views, _, err = h.svc.ListRequests(t.Context(), approver(h), fakeType, requestInput(h).ScopeInput)
	require.NoError(t, err)
	require.Len(t, views, 1)
}

func TestCancelRequest_OnlyRequesterInSameOrg(t *testing.T) {
	h := newHarness(t)
	called := false
	registerPolicy(t, h, &service.Type{OnRejected: func(context.Context, *models.Request) error {
		called = true
		return nil
	}}, nil)
	r := createRequest(t, h)
	wrongOrg := *h.admin
	wrongOrg.OrgID = uuid.New()
	_, err := h.svc.CancelRequest(t.Context(), &wrongOrg, fakeType, r.ID())
	requireError(t, err, 403, "You are not the requester of this request")
	fresh, err := h.stores.Requests.FindByID(t.Context(), r.ID())
	require.NoError(t, err)
	require.Equal(t, r.Record(), fresh.Record())
	require.False(t, called)

	canceled, err := h.svc.CancelRequest(t.Context(), h.admin, fakeType, r.ID())
	require.NoError(t, err)
	require.Equal(t, models.RequestStatusCancelled, canceled.Status())
	require.True(t, called)
}

func matchingGrant(t *testing.T, h *harness, r *models.Request) *models.Grant {
	t.Helper()
	grants, err := h.stores.Grants.List(t.Context(), store.GrantFilter{Type: fakeType, ProjectID: r.ProjectID()})
	require.NoError(t, err)
	require.Len(t, grants, 1)
	return grants[0]
}
