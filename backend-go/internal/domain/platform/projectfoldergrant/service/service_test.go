package service_test

import (
	"context"
	"errors"
	"log/slog"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/projectfoldergrant/models"
	"github.com/infisical/api/internal/domain/platform/projectfoldergrant/service"
	"github.com/infisical/api/internal/domain/platform/projectfoldergrant/store"
	projectfoldergranttest "github.com/infisical/api/internal/domain/platform/projectfoldergrant/testing"
	"github.com/infisical/api/internal/platform/auth"
)

type dependencies struct {
	org, folder, env  uuid.UUID
	sharing, licensed bool
	denied            error
	invalidations     []string
	steps             []string
	scope             service.Scope
}

func (d *dependencies) Authorize(_ context.Context, _ *auth.Identity, _ string, action service.Action, scope *service.Scope) error {
	d.steps = append(d.steps, "permission:"+string(action))
	if scope != nil {
		d.scope = *scope
	}
	return d.denied
}

func (d *dependencies) AllowsSharing(context.Context, uuid.UUID) (bool, error) {
	d.steps = append(d.steps, "org")
	return d.sharing, nil
}

func (d *dependencies) HasSharing(context.Context, string) bool {
	d.steps = append(d.steps, "plan")
	return d.licensed
}

func (d *dependencies) Find(context.Context, string) (*service.Project, error) {
	d.steps = append(d.steps, "project")
	return &service.Project{OrgID: d.org, Slug: "source-slug"}, nil
}

type folders struct{ d *dependencies }

func (f folders) Find(context.Context, string, service.Scope) (uuid.UUID, error) {
	f.d.steps = append(f.d.steps, "folder")
	return f.d.folder, nil
}

func (f folders) Locations(_ context.Context, _ string, _ []uuid.UUID) (map[uuid.UUID]service.Location, error) {
	f.d.steps = append(f.d.steps, "locations")
	return map[uuid.UUID]service.Location{f.d.folder: {
		Scope: service.Scope{Environment: "prod", Path: "/one/two"}, EnvironmentID: f.d.env,
	}}, nil
}

func (d *dependencies) InvalidateProject(_ context.Context, id string) error {
	d.invalidations = append(d.invalidations, id)
	return nil
}

func TestGrantLifecycle(t *testing.T) {
	ctx := t.Context()
	d := &dependencies{org: uuid.New(), folder: uuid.New(), env: uuid.New(), sharing: true, licensed: true}
	fake := projectfoldergranttest.NewFakeStore()
	s := service.New(ctx, slog.Default(), &service.Deps{
		Store: fake, Permission: d, Organization: d, Plan: d, Folders: folders{d}, Projects: d, SecretCache: d,
	})
	actor := &auth.Identity{OrgID: d.org}
	input := service.CreateInput{SourceProjectID: "source", TargetProjectID: "target", Scope: service.Scope{Environment: "prod", Path: "//one//two/"}}
	denied := errors.New("denied")
	d.denied = denied
	_, err := s.Create(ctx, actor, input)
	require.ErrorIs(t, err, denied)
	require.Equal(t, []string{"plan", "org", "permission:create-grant"}, d.steps)
	require.Equal(t, "/one/two", d.scope.Path)
	rows, err := fake.ListOutgoing(ctx, "source")
	require.NoError(t, err)
	require.Empty(t, rows)
	require.Empty(t, d.invalidations)

	d.denied = nil
	created, err := s.Create(ctx, actor, input)
	require.NoError(t, err)
	id := created.Record().ID
	_, err = s.Create(ctx, actor, input)
	require.ErrorContains(t, err, "A grant already exists")
	require.Equal(t, []string{"target"}, d.invalidations)
	outgoing, err := s.ListOutgoing(ctx, actor, "source")
	require.NoError(t, err)
	require.Len(t, outgoing, 1)
	require.Equal(t, "/one/two", outgoing[0].Path)
	incoming, err := s.ListIncoming(ctx, actor, "target")
	require.NoError(t, err)
	require.Len(t, incoming, 1)
	require.Equal(t, id, incoming[0].Grant.Record().ID)
	fake.SetUsage(store.UsageQuery{TargetProjectID: "target", SourceProjectSlug: "source-slug",
		SourceEnvironmentID: d.env, SourceEnvironmentSlug: "prod", SourcePath: "/one/two"}, models.Usage{ImportCount: 2})
	usage, err := s.Usage(ctx, actor, "source", id)
	require.NoError(t, err)
	require.Equal(t, 2, usage.ImportCount)

	d.denied = denied
	d.steps = nil
	_, _, err = s.Delete(ctx, actor, "wrong-source", id)
	require.ErrorContains(t, err, "Grant not found")
	require.Equal(t, []string{"org"}, d.steps)
	d.steps = nil
	_, _, err = s.Delete(ctx, actor, "source", id)
	require.ErrorIs(t, err, denied)
	require.Equal(t, []string{"org", "locations", "permission:revoke-grant"}, d.steps)
	retained, err := fake.Find(ctx, id)
	require.NoError(t, err)
	require.Equal(t, created, retained)
	require.Equal(t, []string{"target"}, d.invalidations)
	d.denied = nil
	deleted, scope, err := s.Delete(ctx, actor, "source", id)
	require.NoError(t, err)
	require.Equal(t, created, deleted)
	require.Equal(t, service.Scope{Environment: "prod", Path: "/one/two"}, scope)
	require.Equal(t, []string{"target", "target"}, d.invalidations)

	d.sharing = false
	d.steps = nil
	empty, err := s.ListIncoming(ctx, actor, "missing")
	require.NoError(t, err)
	require.Empty(t, empty)
	require.Equal(t, []string{"org"}, d.steps)
}
