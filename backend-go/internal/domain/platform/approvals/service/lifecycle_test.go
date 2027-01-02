package service_test

import (
	"context"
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
