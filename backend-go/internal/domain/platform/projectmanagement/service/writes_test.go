package service_test

import (
	"context"
	"log/slog"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/projectmanagement/service"
	"github.com/infisical/api/internal/domain/platform/projects/models"
	projectsservice "github.com/infisical/api/internal/domain/platform/projects/service"
	projectstest "github.com/infisical/api/internal/domain/platform/projects/testing"
	"github.com/infisical/api/internal/platform/auth"
)

type writeRules struct{ deny bool }

func (r writeRules) Assert(string, string, map[string]any) error {
	if r.deny {
		return errDenied
	}
	return nil
}
func (writeRules) HasRole(string) bool   { return false }
func (writeRules) HasBuiltInAdmin() bool { return false }
func (r writeRules) ProjectRules(context.Context, *auth.Identity, string) (service.ProjectRules, error) {
	return r, nil
}
func (writeRules) CanCreate(context.Context, *auth.Identity) (bool, error) { return true, nil }

func TestUpdateProject(t *testing.T) {
	ctx := t.Context()
	fake := projectstest.NewFakeStore()
	actor := &auth.Identity{OrgID: uuid.New()}
	core := projectsservice.New(ctx, slog.Default(), &projectsservice.Deps{Store: fake})
	p, err := fake.Insert(ctx, models.New(models.NewInput{OrgID: actor.OrgID, Name: "Before", Type: models.TypeSecretManager}, time.Now()))
	require.NoError(t, err)
	deps := &service.Deps{Projects: core, Writes: &service.WriteDeps{Updates: core, Permission: writeRules{deny: true}}}
	name := "After"
	rejected := service.New(ctx, slog.Default(), deps)
	_, err = rejected.Update(ctx, actor, p.ID(), &models.Update{Name: &name}, nil)
	require.ErrorIs(t, err, errDenied)
	stored, err := fake.FindByID(ctx, p.ID())
	require.NoError(t, err)
	require.Equal(t, p.Record(), stored.Record())

	deps.Writes.Permission = writeRules{}
	svc := service.New(ctx, slog.Default(), deps)
	_, err = svc.Update(ctx, actor, uuid.NewString(), &models.Update{}, nil)
	require.ErrorContains(t, err, "not found")
	updated, err := svc.Update(ctx, actor, p.ID(), &models.Update{Name: &name}, nil)
	require.NoError(t, err)
	require.Equal(t, name, updated.Name())
}
