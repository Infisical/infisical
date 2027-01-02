package service_test

import (
	"context"
	"log/slog"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	acmodels "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/projectmanagement/service"
	"github.com/infisical/api/internal/domain/platform/projects/models"
	core "github.com/infisical/api/internal/domain/platform/projects/service"
	projectstest "github.com/infisical/api/internal/domain/platform/projects/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type orgAdminAccess struct {
	permission error
	inactive   bool
	member     *acmodels.Membership
}

func (a *orgAdminAccess) AssertAccessAllProjects(context.Context, *auth.Identity) error {
	return a.permission
}

func (a *orgAdminAccess) AssertActiveOrgAccess(_ context.Context, actor *auth.Identity) error {
	if a.inactive {
		return errutil.BadRequest("'%s' is no longer an active member of this organization, so access was not granted.", actor.ActorID)
	}
	return nil
}

func (a *orgAdminAccess) FindMember(context.Context, acmodels.Scope, acmodels.Actor) (*acmodels.Membership, error) {
	if a.member != nil {
		return acmodels.RestoreMembership(a.member.Record()), nil
	}
	return nil, nil
}

func (a *orgAdminAccess) Insert(_ context.Context, member *acmodels.Membership) error {
	a.member = member
	return nil
}

func (a *orgAdminAccess) ReplaceRoles(_ context.Context, _ uuid.UUID, roles []acmodels.RoleInput, now time.Time) error {
	return a.member.ChangeRoles(roles, nil, now)
}

func TestOrganizationAdminProjects(t *testing.T) {
	ctx := t.Context()
	logger := slog.New(slog.DiscardHandler)
	actor := &auth.Identity{OrgID: uuid.New(), ActorID: uuid.New(), Actor: auth.ActorTypeUser}
	fake := projectstest.NewFakeStore()
	projects := core.New(ctx, logger, &core.Deps{Store: fake})
	a := &orgAdminAccess{}
	svc := service.New(ctx, logger, &service.Deps{Projects: projects, OrgAdmin: &service.OrgAdminDeps{
		Projects: projects, Permission: a, Memberships: pgtx.NewInMemoryRunner[service.AdminMemberships](a, func() func() {
			before := a.member
			if before != nil {
				before = acmodels.RestoreMembership(before.Record())
			}
			return func() { a.member = before }
		}),
	}})
	insert := func(name string, orgID uuid.UUID) *models.Project {
		t.Helper()
		p, err := fake.Insert(ctx, models.New(models.NewInput{OrgID: orgID, Name: name, Slug: name, Type: models.TypeSecretManager}, time.Now()))
		require.NoError(t, err)
		return p
	}
	z := insert("Zulu", actor.OrgID)
	alpha := insert("Alpha", actor.OrgID)
	other := insert("Foreign", uuid.New())
	deleted := insert("Deleted", actor.OrgID)
	rec := deleted.Record()
	now := time.Now()
	rec.DeleteAfter = &now
	_, err := fake.SoftDelete(ctx, models.Restore(rec))
	require.NoError(t, err)

	found, count, err := svc.ListOrgProjects(ctx, actor, service.OrgProjectsPage{Limit: 1})
	require.NoError(t, err)
	require.Equal(t, 2, count)
	require.Len(t, found, 1)
	require.Equal(t, alpha.ID(), found[0].ID())
	found, count, err = svc.ListOrgProjects(ctx, actor, service.OrgProjectsPage{Search: "UL", Limit: 50})
	require.NoError(t, err)
	require.Equal(t, 1, count)
	require.Len(t, found, 1)
	require.Equal(t, z.ID(), found[0].ID())
	found, count, err = svc.ListOrgProjects(ctx, actor, service.OrgProjectsPage{Offset: 2})
	require.NoError(t, err)
	require.Empty(t, found)
	require.Zero(t, count)

	a.permission = errutil.Forbidden("denied")
	_, _, err = svc.ListOrgProjects(ctx, actor, service.OrgProjectsPage{})
	require.ErrorIs(t, err, a.permission)
	_, err = svc.GrantAdminAccessAsOrgAdmin(ctx, actor, other.ID())
	require.ErrorIs(t, err, a.permission)
	require.Nil(t, a.member)
	a.permission = nil
	for _, id := range []string{uuid.NewString(), other.ID(), deleted.ID()} {
		_, err = svc.GrantAdminAccessAsOrgAdmin(ctx, actor, id)
		require.ErrorContains(t, err, "Project with ID '"+id+"' not found")
		require.Nil(t, a.member)
	}
	grant, err := svc.GrantAdminAccessAsOrgAdmin(ctx, actor, alpha.ID())
	require.NoError(t, err)
	require.True(t, grant.IsNewMember)
	require.Len(t, grant.Membership.Roles(), 1)
	require.Equal(t, "admin", grant.Membership.Roles()[0].Record().Role)
	require.NoError(t, a.member.ChangeRoles([]acmodels.RoleInput{{Role: "viewer"}}, nil, now))
	before := a.member.Record()
	a.inactive = true
	_, err = svc.GrantAdminAccessAsOrgAdmin(ctx, actor, alpha.ID())
	require.ErrorContains(t, err, "is no longer an active member")
	require.Equal(t, before, a.member.Record())
	a.inactive = false
	grant, err = svc.GrantAdminAccessAsOrgAdmin(ctx, actor, alpha.ID())
	require.NoError(t, err)
	require.False(t, grant.IsNewMember)
	require.Equal(t, before.ID, grant.Membership.ID())
	require.Len(t, a.member.Roles(), 1)
	require.Equal(t, "admin", a.member.Roles()[0].Record().Role)
}
