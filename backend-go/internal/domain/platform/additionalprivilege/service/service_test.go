package service_test

import (
	"context"
	"log/slog"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	access "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	accessservice "github.com/infisical/api/internal/domain/platform/accesscontrol/service"
	accesstest "github.com/infisical/api/internal/domain/platform/accesscontrol/testing"
	"github.com/infisical/api/internal/domain/platform/additionalprivilege/models"
	"github.com/infisical/api/internal/domain/platform/additionalprivilege/service"
	privtest "github.com/infisical/api/internal/domain/platform/additionalprivilege/testing"
	license "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type fixture struct {
	*service.Service
	dir                                   *privtest.FakeStore
	actor                                 *auth.Identity
	target                                service.Target
	reader                                *accessservice.Privileges
	rules, targetRules                    []casl.Rule
	projectMembership, resourceMembership bool
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	f := &fixture{
		dir: privtest.NewFakeStore(), actor: &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: uuid.New()},
		target:            service.Target{IdentityID: uuid.NewString(), ProjectSlug: "legacy"},
		rules:             []casl.Rule{{Action: casl.StringList{"edit", "read", "grant-privileges"}, Subject: casl.StringList{"identity"}}},
		projectMembership: true,
	}
	f.dir.SeedProject(f.actor.OrgID, "legacy", models.RestoreProject("p", "Legacy", "secret-manager", true, true))
	persistence := accesstest.NewFakePrivileges()
	f.reader = accessservice.NewPrivileges(accessservice.PrivilegesDeps{
		Privileges: persistence,
		Runner:     pgtx.NewInMemoryRunner(accessservice.PrivilegeStores{Privileges: persistence}, persistence.Snapshot),
	})
	f.Service = service.New(t.Context(), slog.New(slog.DiscardHandler), &service.Deps{
		Store: f.dir, Reader: f.reader, Writer: f.reader, Permission: f, Memberships: f, Plan: f,
	})
	return f
}
func (f *fixture) Rules(_ context.Context, actor *auth.Identity, _ string) (*casl.Ability, error) {
	if actor.Actor == auth.ActorTypeIdentity {
		return casl.NewAbility(f.targetRules)
	}
	return casl.NewAbility(f.rules)
}
func (*fixture) AssertFolderGrantBoundaryAvailable(context.Context, *auth.Identity, string) error {
	return nil
}
func (f *fixture) HasDirectMembership(_ context.Context, _ uuid.UUID, _ string, _ access.Actor, projectOnly bool) (bool, error) {
	return f.projectMembership || (!projectOnly && f.resourceMembership), nil
}
func (*fixture) ProjectResourceLimits(context.Context, uuid.UUID) license.ResourceLimits {
	return license.NoResourceLimits()
}

func TestIdentityPrivilegeLifecycle(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	list, err := f.List(ctx, f.actor, f.target)
	require.NoError(t, err)
	require.Empty(t, list)
	permissions := []models.Permission{{Action: "read", Subject: "secrets"}}
	permanent, err := f.Create(ctx, f.actor, f.target, "", permissions, access.TemporaryInput{})
	require.NoError(t, err)
	require.Len(t, permanent.Name(), 8)
	require.False(t, permanent.Record().IsTemporary)

	start := time.Now().UTC().Truncate(time.Second)
	temporary, err := f.Create(ctx, f.actor, f.target, "extra", permissions, access.TemporaryInput{IsTemporary: true, Range: "1h", StartsAt: &start})
	require.NoError(t, err)
	require.Equal(t, start.Add(time.Hour), *temporary.Record().EndsAt)
	rules, err := temporary.Rules()
	require.NoError(t, err)
	require.Len(t, rules, 4)
	require.Equal(t, casl.StringList{"read", "readValue"}, rules[2].Action)

	updated, err := f.Change(ctx, f.actor, f.target, "extra", []models.Permission{}, access.PrivilegeChanges{})
	require.NoError(t, err)
	require.Equal(t, temporary.ID(), updated.ID())
	rules, err = updated.Rules()
	require.NoError(t, err)
	require.Empty(t, rules)
	got, err := f.Get(ctx, f.actor, f.target, "extra")
	require.NoError(t, err)
	require.Equal(t, updated.ID(), got.ID())
	f.projectMembership, f.resourceMembership = false, true
	list, err = f.List(ctx, f.actor, f.target)
	require.NoError(t, err)
	require.Len(t, list, 2)
	deleted, err := f.Delete(ctx, f.actor, f.target, "extra")
	require.NoError(t, err)
	require.Equal(t, updated.ID(), deleted.ID())
	_, err = f.Get(ctx, f.actor, f.target, "extra")
	require.ErrorContains(t, err, "Privilege with name extra not found")
}

func TestIdentityPrivilegeRejectionsLeaveRowsUnchanged(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	permissions := []models.Permission{{Action: "read", Subject: "secrets"}}
	original, err := f.Create(ctx, f.actor, f.target, "extra", permissions, access.TemporaryInput{})
	require.NoError(t, err)
	_, err = f.Create(ctx, f.actor, f.target, "extra", permissions, access.TemporaryInput{})
	require.ErrorContains(t, err, "Additional privilege with name extra exists")
	_, err = f.Change(ctx, f.actor, f.target, "extra", nil, access.PrivilegeChanges{})
	require.ErrorContains(t, err, "Permission or privilegePermission must be provided")

	f.projectMembership, f.resourceMembership = false, true
	_, err = f.Change(ctx, f.actor, f.target, "extra", permissions, access.PrivilegeChanges{})
	require.ErrorContains(t, err, "Actor doesn't have membership")
	f.projectMembership = true

	f.rules = []casl.Rule{{Action: casl.StringList{"read"}, Subject: casl.StringList{"identity"}}}
	_, err = f.Delete(ctx, f.actor, f.target, "missing")
	require.ErrorContains(t, err, "Privilege with name missing not found")
	_, err = f.Delete(ctx, f.actor, f.target, "extra")
	require.ErrorContains(t, err, "You are not allowed to edit on identity")
	f.dir.SeedProject(f.actor.OrgID, "legacy", models.RestoreProject("p", "Legacy", "secret-manager", false, true))
	_, err = f.Create(ctx, f.actor, f.target, "other", permissions, access.TemporaryInput{})
	require.ErrorContains(t, err, "You are not allowed to edit on identity")
	f.rules[0].Action = append(f.rules[0].Action, "edit", "grant-privileges")
	_, err = f.Create(ctx, f.actor, f.target, "other", permissions, access.TemporaryInput{})
	require.ErrorContains(t, err, "Additional privileges are not available for project 'Legacy'")

	_, err = f.Get(ctx, f.actor, service.Target{IdentityID: uuid.NewString(), ProjectSlug: "legacy"}, "extra")
	require.ErrorContains(t, err, "Additional privilege with id "+original.ID().String()+" doesn't exist")
	got, err := f.Get(ctx, f.actor, f.target, "extra")
	require.NoError(t, err)
	require.Equal(t, original.Record(), got.Record())
	rows, err := f.List(ctx, f.actor, f.target)
	require.NoError(t, err)
	require.Len(t, rows, 1)
}
