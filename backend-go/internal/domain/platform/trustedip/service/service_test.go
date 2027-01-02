package service_test

import (
	"context"
	"log/slog"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	license "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/domain/platform/trustedip/models"
	"github.com/infisical/api/internal/domain/platform/trustedip/service"
	trustediptest "github.com/infisical/api/internal/domain/platform/trustedip/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type dependencies struct {
	plan          *license.Plan
	permissionErr error
	calls         []string
}

func (d *dependencies) AssertTrustedIPs(_ context.Context, _ *auth.Identity, _, action string) error {
	d.calls = append(d.calls, action)
	return d.permissionErr
}
func (d *dependencies) FindProjectOrg(context.Context, string) (uuid.UUID, error) {
	d.calls = append(d.calls, "project")
	return uuid.Nil, nil
}
func (d *dependencies) GetPlan(context.Context, string) *license.Plan {
	d.calls = append(d.calls, "plan")
	return d.plan
}
func (d *dependencies) GetResourceLimits(context.Context, string) license.ResourceLimits {
	d.calls = append(d.calls, "limits")
	return license.ResourceLimitsFromPlan(d.plan)
}

func setup(t *testing.T, features map[string]any) (*service.Service, *trustediptest.FakeStore, *dependencies) {
	t.Helper()
	plan, err := license.RestorePlan(features)
	require.NoError(t, err)
	deps := &dependencies{plan: plan}
	st := trustediptest.NewFakeStore()
	return service.New(t.Context(), slog.New(slog.DiscardHandler), &service.Deps{
		Store: st, Permissions: deps, Projects: deps, Plans: deps,
	}), st, deps
}

func TestAdd_LandsOnCapThenLeavesStateUnchangedAtCap(t *testing.T) {
	svc, st, deps := setup(t, map[string]any{"ipAllowlisting": true, "platformTrustedIpsPerProjectLimit": 1})
	ctx := t.Context()
	actor := &auth.Identity{}
	row, err := svc.Add(ctx, actor, "project", "192.0.2.15/24", "initial", false)
	require.NoError(t, err)
	require.Equal(t, []string{"create", "project", "plan", "limits"}, deps.calls)
	require.Equal(t, 1, st.CountCalls())

	_, err = svc.Add(ctx, actor, "project", "::1", "", true)
	require.ErrorContains(t, err, "This project already has the maximum of 1 trusted IP entries.")
	require.Equal(t, 2, st.CountCalls())
	rows, err := st.List(ctx, "project")
	require.NoError(t, err)
	require.Equal(t, 1, len(rows))
	require.Equal(t, row.ID, rows[0].ID)
}

func TestAdd_UncappedPlanDoesNotCount(t *testing.T) {
	svc, st, _ := setup(t, map[string]any{"ipAllowlisting": true})
	_, err := svc.Add(t.Context(), &auth.Identity{}, "project", "::1", "", true)
	require.NoError(t, err)
	require.Zero(t, st.CountCalls())
}

func TestWrite_RejectionOrderAndUnchangedState(t *testing.T) {
	svc, _, deps := setup(t, map[string]any{"ipAllowlisting": true})
	ctx := t.Context()
	actor := &auth.Identity{}
	row, err := svc.Add(ctx, actor, "project", "192.0.2.15/24", "initial", false)
	require.NoError(t, err)

	deps.permissionErr = errutil.Forbidden("Denied")
	deps.calls = nil
	_, err = svc.Update(ctx, actor, "project", row.ID.String(), "invalid", "changed")
	require.ErrorIs(t, err, deps.permissionErr)
	require.Equal(t, []string{"create"}, deps.calls)
	deps.permissionErr = nil

	deps.plan, err = license.RestorePlan(map[string]any{})
	require.NoError(t, err)
	deps.calls = nil
	_, err = svc.Update(ctx, actor, "project", row.ID.String(), "invalid", "changed")
	require.ErrorContains(t, err, "Failed to add IP access range due to plan restriction.")
	require.Equal(t, []string{"create", "project", "plan"}, deps.calls)
	_, err = svc.Delete(ctx, actor, "project", row.ID.String())
	require.ErrorContains(t, err, "Failed to add IP access range due to plan restriction.")

	deps.calls = nil
	rows, err := svc.List(ctx, actor, "project")
	require.NoError(t, err)
	require.Equal(t, []models.Entry{*row}, rows)
	require.Equal(t, []string{"read"}, deps.calls)
}
