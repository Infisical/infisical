package service_test

import (
	"context"
	"encoding/json"
	"log/slog"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/approvals/models"
	"github.com/infisical/api/internal/domain/platform/approvals/service"
	"github.com/infisical/api/internal/domain/platform/approvals/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func laterService(t *testing.T, h *harness, after time.Duration, events *[]service.RequestEvent) *service.Service {
	t.Helper()
	svc := service.New(t.Context(), slog.Default(), &service.Deps{
		Tx: h.tx, Stores: h.stores, ProjectRoles: h.project, ProjectMembers: h.project,
		ProjectAccess: h.project, OrgAccess: h.project,
		Now: func() time.Time { return time.Now().Add(after) },
	})
	svc.RegisterType(&service.Type{Name: fakeType, ProjectWide: true,
		EmitRequestEvent: func(_ context.Context, _ *pgtx.Tx, event service.RequestEvent, _ *models.Request) error {
			*events = append(*events, event)
			return nil
		},
	})
	return svc
}

func TestExpireOverdueRequests(t *testing.T) {
	h := newHarness(t)
	ttl := "1h"
	registerPolicy(t, h, &service.Type{}, func(in *service.CreatePolicyInput) { in.MaxRequestTTL = &ttl })
	in := requestInput(h)
	in.RequestDuration = "1h"
	request, err := h.svc.CreateRequest(t.Context(), h.admin, fakeType, in)
	require.NoError(t, err)

	var events []service.RequestEvent
	expired, err := laterService(t, h, time.Minute, &events).ExpireOverdueRequests(t.Context())
	require.NoError(t, err)
	require.Zero(t, expired)
	require.Empty(t, events)

	expired, err = laterService(t, h, 2*time.Hour, &events).ExpireOverdueRequests(t.Context())
	require.NoError(t, err)
	require.Equal(t, 1, expired)
	require.Equal(t, []service.RequestEvent{service.RequestExpired}, events)
	stored, err := h.stores.Requests.FindByID(t.Context(), request.ID())
	require.NoError(t, err)
	require.Equal(t, models.RequestStatusExpired, stored.Status())
}

func TestCloseDeletedPrivilegeGrants(t *testing.T) {
	h := newHarness(t)
	registerPolicy(t, h, &service.Type{PrepareGrant: prepareGrant}, nil)
	grant := approveWithGrant(t, h).Grant

	require.NoError(t, h.svc.CloseDeletedPrivilegeGrants(t.Context(), nil, nil))
	stored, err := h.stores.Grants.FindByID(t.Context(), grant.ID())
	require.NoError(t, err)
	require.Equal(t, models.GrantStatusActive, stored.Status())

	err = h.tx.Run(t.Context(), func(ctx context.Context, _ store.Stores, tx *pgtx.Tx) error {
		return h.svc.CloseDeletedPrivilegeGrants(ctx, tx, []uuid.UUID{uuid.MustParse(grant.ID())})
	})
	require.NoError(t, err)
	stored, err = h.stores.Grants.FindByID(t.Context(), grant.ID())
	require.NoError(t, err)
	require.Equal(t, models.GrantStatusRevoked, stored.Status())
}

func TestLifecycleMaintenance(t *testing.T) {
	h := newHarness(t)
	var events []service.RequestEvent
	h.svc.RegisterType(&service.Type{Name: fakeType, ProjectWide: true, SupportsBreakGlass: true,
		MatchPolicy: func(ctx context.Context, projectID string, _ json.RawMessage) (*models.Policy, error) {
			policies, err := h.stores.Policies.ListByScope(ctx, store.PolicyFilter{Type: fakeType, ProjectID: projectID})
			if err != nil || len(policies) == 0 {
				return nil, err
			}
			return policies[0], nil
		},
		PrepareGrant: prepareGrant,
		MatchesGrant: func(attributes, inputs json.RawMessage) bool { return string(attributes) == string(inputs) },
		EmitRequestEvent: func(_ context.Context, _ *pgtx.Tx, event service.RequestEvent, _ *models.Request) error {
			events = append(events, event)
			return nil
		},
	})
	in := h.input()
	in.Bypassers = []models.Approver{models.UserApprover(h.approver)}
	policy, err := h.svc.CreatePolicy(t.Context(), h.admin, fakeType, in)
	require.NoError(t, err)
	ctx := t.Context()
	run := func(fn func(tx *pgtx.Tx) error) {
		t.Helper()
		require.NoError(t, h.tx.Run(ctx, func(_ context.Context, _ store.Stores, tx *pgtx.Tx) error { return fn(tx) }))
	}

	run(func(tx *pgtx.Tx) error {
		return h.svc.RemoveApprover(ctx, tx, store.ApproverSubjectFilter{ProjectID: h.projectID, UserID: &h.approver})
	})
	run(func(tx *pgtx.Tx) error {
		return h.svc.RemoveBypasser(ctx, tx, store.ApproverSubjectFilter{ProjectID: h.projectID, UserID: &h.approver})
	})
	stored, err := h.stores.Policies.FindByID(ctx, policy.ID())
	require.NoError(t, err)
	require.Empty(t, stored.Steps()[0].Approvers)
	require.Empty(t, stored.Bypassers())

	request := createRequest(t, h)
	var closed bool
	run(func(tx *pgtx.Tx) (err error) {
		closed, err = h.svc.ClosePendingRequest(ctx, tx, request.ID(), models.ClosureCancelled)
		return err
	})
	require.True(t, closed)
	require.Equal(t, service.RequestCancelled, events[len(events)-1])
	run(func(tx *pgtx.Tx) (err error) {
		closed, err = h.svc.ClosePendingRequest(ctx, tx, request.ID(), models.ClosureCancelled)
		return err
	})
	require.False(t, closed)

	stale := createRequest(t, h)
	other := createRequest(t, h)
	run(func(tx *pgtx.Tx) error {
		return h.svc.ReapSubject(ctx, tx, fakeType, service.ReapSubjectInput{
			ProjectID: h.projectID, Inputs: stale.Payload(), ActorID: h.admin.ActorID.String(), Reason: "deleted",
		})
	})
	for _, id := range []string{stale.ID(), other.ID()} {
		found, err := h.stores.Requests.FindByID(ctx, id)
		require.NoError(t, err)
		require.Equal(t, models.RequestStatusCancelled, found.Status())
	}

	canceled, err := h.svc.CancelPendingRequest(ctx, request.ID())
	require.NoError(t, err)
	require.Nil(t, canceled)
	pending := createRequest(t, h)
	canceled, err = h.svc.CancelPendingRequest(ctx, pending.ID())
	require.NoError(t, err)
	require.Equal(t, models.RequestStatusCancelled, canceled.Status())
}

func TestDeletePolicyInTx(t *testing.T) {
	h := newHarness(t)
	policy := registerPolicy(t, h, &service.Type{PrepareGrant: prepareGrant}, nil)
	grant := approveWithGrant(t, h).Grant
	pending := createRequest(t, h)

	var revoked []*models.Grant
	err := h.tx.Run(t.Context(), func(ctx context.Context, _ store.Stores, tx *pgtx.Tx) (err error) {
		revoked, err = h.svc.DeletePolicyInTx(ctx, tx, policy.ID(), nil)
		return err
	})
	require.NoError(t, err)
	require.Len(t, revoked, 1)
	require.Equal(t, grant.ID(), revoked[0].ID())
	stored, err := h.stores.Grants.FindByID(t.Context(), grant.ID())
	require.NoError(t, err)
	require.Equal(t, models.GrantStatusRevoked, stored.Status())
	request, err := h.stores.Requests.FindByID(t.Context(), pending.ID())
	require.NoError(t, err)
	require.Equal(t, models.RequestStatusCancelled, request.Status())
	gone, err := h.stores.Policies.FindByID(t.Context(), policy.ID())
	require.NoError(t, err)
	require.Nil(t, gone)
}
