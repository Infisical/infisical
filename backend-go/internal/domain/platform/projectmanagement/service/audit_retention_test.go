package service_test

import (
	"context"
	"log/slog"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	license "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/domain/platform/projectmanagement/service"
	"github.com/infisical/api/internal/domain/platform/projects/models"
	projectsservice "github.com/infisical/api/internal/domain/platform/projects/service"
	projectstest "github.com/infisical/api/internal/domain/platform/projects/testing"
	"github.com/infisical/api/internal/platform/auth"
)

type fixedPlan struct{ plan *license.Plan }

func (p fixedPlan) Plan(context.Context, uuid.UUID) *license.Plan { return p.plan }

func TestUpdateAuditLogsRetention(t *testing.T) {
	ctx := t.Context()
	fake := projectstest.NewFakeStore()
	actor := &auth.Identity{OrgID: uuid.New()}
	core := projectsservice.New(ctx, slog.Default(), &projectsservice.Deps{Store: fake})
	p, err := fake.Insert(ctx, models.New(models.NewInput{OrgID: actor.OrgID, Name: "P", Type: models.TypeSecretManager}, time.Now()))
	require.NoError(t, err)
	withoutFeature, err := license.RestorePlan(map[string]any{"auditLogs": false})
	require.NoError(t, err)
	capped, err := license.RestorePlan(map[string]any{"auditLogs": true, "auditLogsRetentionDays": 30})
	require.NoError(t, err)
	deps := &service.Deps{Projects: core, Writes: &service.WriteDeps{Updates: core, Permission: writeRules{deny: true}, Plan: fixedPlan{capped}}}

	unchanged := func() {
		t.Helper()
		stored, err := fake.FindByID(ctx, p.ID())
		require.NoError(t, err)
		require.Equal(t, p.Record(), stored.Record())
	}
	_, err = service.New(ctx, slog.Default(), deps).UpdateAuditLogsRetention(ctx, actor, p.ID(), 10)
	require.ErrorIs(t, err, errDenied)
	unchanged()

	deps.Writes.Permission = writeRules{}
	svc := service.New(ctx, slog.Default(), deps)
	_, err = svc.UpdateAuditLogsRetention(ctx, actor, uuid.NewString(), 10)
	require.ErrorContains(t, err, "not found")
	_, err = svc.UpdateAuditLogsRetention(ctx, actor, p.ID(), 31)
	require.ErrorContains(t, err, "Failed to update audit logs retention due to plan limit reached. Upgrade plan to increase.")
	unchanged()
	deps.Writes.Plan = fixedPlan{withoutFeature}
	_, err = service.New(ctx, slog.Default(), deps).UpdateAuditLogsRetention(ctx, actor, p.ID(), 1)
	require.ErrorContains(t, err, "plan limit reached")
	unchanged()

	deps.Writes.Plan = fixedPlan{capped}
	updated, err := service.New(ctx, slog.Default(), deps).UpdateAuditLogsRetention(ctx, actor, p.ID(), 30)
	require.NoError(t, err)
	require.Equal(t, 30, *updated.Record().AuditLogsRetentionDays)
}
