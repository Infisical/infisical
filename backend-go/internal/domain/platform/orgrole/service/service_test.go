package service_test

import (
	"context"
	"log/slog"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	access "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	accesscontrolservice "github.com/infisical/api/internal/domain/platform/accesscontrol/service"
	accesscontroltest "github.com/infisical/api/internal/domain/platform/accesscontrol/testing"
	license "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/domain/platform/organizations/orgpermission"
	"github.com/infisical/api/internal/domain/platform/orgrole/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/casl"
)

type fixture struct {
	role    string
	plan    map[string]any
	mapped  bool
	checked []string
}

func (f *fixture) GetOrgPermission(_ context.Context, _ *auth.Identity, id uuid.UUID, scope orgpermission.ActionScope) (*orgpermission.Permission, error) {
	f.checked = append(f.checked, string(scope))
	m := access.RestoreHeldMembership(access.HeldMembershipRecord{ID: uuid.New(), IsActive: true, Scope: access.OrgScope(id),
		Roles: []access.RoleAssignmentRecord{{Role: f.role}}})
	return orgpermission.FromGrants(access.RestoreActorGrants([]access.HeldMembership{m}, nil, nil, ""), nil, false, true, time.Now())
}

func (f *fixture) GetPlan(context.Context, string) *license.Plan {
	plan, _ := license.RestorePlan(f.plan)
	return plan
}

func (f *fixture) GetResourceLimits(context.Context, string) license.ResourceLimits {
	return license.ResourceLimits{}
}

func (f *fixture) IsRoleMapped(context.Context, uuid.UUID, uuid.UUID) (bool, error) {
	return f.mapped, nil
}

func newService(t *testing.T, f *fixture) (*service.Service, *accesscontroltest.FakeRoles, *auth.Identity) {
	t.Helper()
	roles := accesscontroltest.NewFakeRoles()
	org := roles.NewOrg()
	svc := service.New(t.Context(), slog.New(slog.DiscardHandler), &service.Deps{
		Permissions: f, Roles: accesscontrolservice.NewRoles(roles), Plans: f, Mappings: f,
	})
	return svc, roles, &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: org, RootOrgID: org}
}

var readSecrets = []casl.Rule{{Subject: casl.StringList{"role"}, Action: casl.StringList{"read"}, ActionIsList: true}}

func TestCreateListGetDelete(t *testing.T) {
	f := &fixture{role: orgpermission.RoleAdmin, plan: map[string]any{"rbac": true}}
	svc, _, actor := newService(t, f)
	ctx := t.Context()

	created, err := svc.CreateRole(ctx, actor, service.CreateInput{Slug: "auditor", Name: "Auditor", Rules: readSecrets})
	require.NoError(t, err)
	require.Equal(t, "auditor", created.Slug)
	require.Equal(t, actor.OrgID, created.OrgID)

	views, err := svc.ListRoles(ctx, actor)
	require.NoError(t, err)
	require.Len(t, views, 4)
	require.Equal(t, []string{"admin", "member", "no-access", "auditor"}, []string{views[0].Slug, views[1].Slug, views[2].Slug, views[3].Slug})

	bySlug, err := svc.GetRoleBySlug(ctx, actor, "admin")
	require.NoError(t, err)
	require.Equal(t, "Admin", bySlug.Name)
	byID, err := svc.GetRoleByID(ctx, actor, bySlug.ID.String())
	require.NoError(t, err)
	require.Equal(t, "admin", byID.Slug)

	_, err = svc.GetRoleBySlug(ctx, actor, "missing")
	requireStatus(t, err, 404, "Role with slug missing not found")

	name := "Auditors"
	updated, err := svc.UpdateRole(ctx, actor, created.ID.String(), service.UpdateInput{Name: &name})
	require.NoError(t, err)
	require.Equal(t, "Auditors", updated.Name)
	require.Len(t, updated.Permissions, 1)

	deleted, err := svc.DeleteRole(ctx, actor, created.ID.String())
	require.NoError(t, err)
	require.Equal(t, "auditor", deleted.Slug)
	_, err = svc.GetRoleByID(ctx, actor, created.ID.String())
	requireStatus(t, err, 404, "Role with id "+created.ID.String()+" not found")
}

func TestRejectionsLeaveRolesUnchanged(t *testing.T) {
	ctx := t.Context()

	t.Run("no rbac on plan", func(t *testing.T) {
		svc, roles, actor := newService(t, &fixture{role: orgpermission.RoleAdmin, plan: map[string]any{}})
		_, err := svc.CreateRole(ctx, actor, service.CreateInput{Slug: "auditor", Name: "Auditor", Rules: readSecrets})
		requireStatus(t, err, 400, "Failed to create custom role due to plan RBAC restriction. Upgrade to Infisical Enterprise plan to create custom roles.")
		listed, err := roles.ListByOwner(ctx, access.OrgRoles(actor.OrgID))
		require.NoError(t, err)
		require.Empty(t, listed)
	})

	t.Run("member cannot create", func(t *testing.T) {
		svc, roles, actor := newService(t, &fixture{role: orgpermission.RoleNoAccess, plan: map[string]any{"rbac": true}})
		_, err := svc.CreateRole(ctx, actor, service.CreateInput{Slug: "auditor", Name: "Auditor", Rules: readSecrets})
		requireStatus(t, err, 403, "You are not allowed to create on role")
		listed, err := roles.ListByOwner(ctx, access.OrgRoles(actor.OrgID))
		require.NoError(t, err)
		require.Empty(t, listed)
	})

	t.Run("sub-org cannot grant root-only subjects", func(t *testing.T) {
		f := &fixture{role: orgpermission.RoleAdmin, plan: map[string]any{"rbac": true}}
		svc, _, actor := newService(t, f)
		actor.RootOrgID = uuid.New()
		_, err := svc.CreateRole(ctx, actor, service.CreateInput{Slug: "sso", Name: "SSO", Rules: []casl.Rule{
			{Subject: casl.StringList{"sso"}, Action: casl.StringList{"read"}},
		}})
		requireStatus(t, err, 400, "Suborganization contains invalid permission subjects: sso")
		require.Empty(t, f.checked, "refused before the permission check")
	})

	t.Run("mapped role cannot be deleted", func(t *testing.T) {
		f := &fixture{role: orgpermission.RoleAdmin, plan: map[string]any{"rbac": true}}
		svc, _, actor := newService(t, f)
		created, err := svc.CreateRole(ctx, actor, service.CreateInput{Slug: "auditor", Name: "Auditor", Rules: readSecrets})
		require.NoError(t, err)
		f.mapped = true
		_, err = svc.DeleteRole(ctx, actor, created.ID.String())
		requireStatus(t, err, 400, "Cannot delete role assigned to external group organization role mapping. Please re-assign external mapping and try again.")
		_, err = svc.GetRoleByID(ctx, actor, created.ID.String())
		require.NoError(t, err)
	})
}

func TestGetPermissions(t *testing.T) {
	svc, _, actor := newService(t, &fixture{role: orgpermission.RoleMember})
	held, err := svc.GetPermissions(t.Context(), actor)
	require.NoError(t, err)
	require.Len(t, held.Memberships, 1)
	require.Equal(t, []string{"member"}, held.Memberships[0].Roles)
	require.NotEmpty(t, held.Packed)
}

func requireStatus(t *testing.T, err error, status int, message string) {
	t.Helper()
	var e *errutil.Error
	require.ErrorAs(t, err, &e)
	require.Equal(t, status, e.Status)
	require.Equal(t, message, e.Message)
}
