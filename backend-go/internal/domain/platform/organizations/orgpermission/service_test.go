package orgpermission_test

import (
	"context"
	"io"
	"log/slog"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	accesscontrol "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	accesscontrolservice "github.com/infisical/api/internal/domain/platform/accesscontrol/service"
	accesscontroltest "github.com/infisical/api/internal/domain/platform/accesscontrol/testing"
	"github.com/infisical/api/internal/domain/platform/organizations/orgpermission"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/casl"
)

type privilegeSystem struct{ usesNew bool }

func (p privilegeSystem) UsesNewPrivilegeSystem(context.Context, uuid.UUID) (bool, error) {
	return p.usesNew, nil
}

type fixture struct {
	grants  *accesscontroltest.FakeGrants
	roles   *accesscontroltest.FakeRoles
	service *orgpermission.Service
	orgID   uuid.UUID
}

func arrange() *fixture {
	grants := accesscontroltest.NewFakeGrants()
	roles := accesscontroltest.NewFakeRoles()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	return &fixture{
		grants: grants,
		roles:  roles,
		orgID:  grants.NewOrg(),
		service: orgpermission.NewService(orgpermission.Deps{
			Grants:          accesscontrolservice.NewActorGrants(logger, accesscontrolservice.ActorGrantsDeps{Grants: grants}),
			Roles:           accesscontrolservice.NewRoles(roles),
			PrivilegeSystem: privilegeSystem{usesNew: true},
		}),
	}
}

func (f *fixture) userWithRole(role string) *auth.Identity {
	userID := f.grants.NewUser()
	f.grants.AddMembership(accesscontrol.OrgScope(f.orgID), accesscontrol.Actor{Kind: accesscontrol.ActorUser, ID: userID}, true, accesscontroltest.RoleSeed{Role: role})
	return f.user(userID)
}

func (f *fixture) user(userID uuid.UUID) *auth.Identity {
	return &auth.Identity{Actor: auth.ActorTypeUser, ActorID: userID, OrgID: f.orgID, RootOrgID: f.orgID}
}

func requireMessage(t *testing.T, err error, status int, name, message string) {
	t.Helper()
	var apiErr *errutil.Error
	require.ErrorAs(t, err, &apiErr)
	require.Equal(t, status, apiErr.Status)
	require.Equal(t, name, apiErr.Name)
	require.Equal(t, message, apiErr.Message)
}

func TestGetOrgPermission(t *testing.T) {
	ctx := context.Background()

	t.Run("lets an org admin create members and refuses an org member", func(t *testing.T) {
		f := arrange()
		admin, err := f.service.GetOrgPermission(ctx, f.userWithRole(orgpermission.RoleAdmin), f.orgID, orgpermission.ScopeAny)
		require.NoError(t, err)
		member, err := f.service.GetOrgPermission(ctx, f.userWithRole(orgpermission.RoleMember), f.orgID, orgpermission.ScopeAny)
		require.NoError(t, err)

		require.True(t, admin.Can(orgpermission.MemberActionCreate, orgpermission.SubjectMember, nil))
		require.True(t, admin.HasRole(orgpermission.RoleAdmin))
		require.False(t, member.Can(orgpermission.MemberActionCreate, orgpermission.SubjectMember, nil))
		requireMessage(t, member.Assert(orgpermission.MemberActionCreate, orgpermission.SubjectMember, nil), 403, "PermissionDenied", "You are not allowed to create on member")
	})

	t.Run("applies a custom role's own rules and knows it by its slug", func(t *testing.T) {
		f := arrange()
		packed, err := casl.PackRules([]casl.Rule{{Action: casl.StringList{"read"}, Subject: casl.StringList{"audit-logs"}}})
		require.NoError(t, err)
		roleID := f.grants.NewCustomRole(f.orgID, "Auditor", "auditor", packed)
		userID := f.grants.NewUser()
		f.grants.AddMembership(accesscontrol.OrgScope(f.orgID), accesscontrol.Actor{Kind: accesscontrol.ActorUser, ID: userID}, true, accesscontroltest.RoleSeed{Role: orgpermission.RoleCustom, CustomRoleID: &roleID})

		permission, err := f.service.GetOrgPermission(ctx, f.user(userID), f.orgID, orgpermission.ScopeAny)

		require.NoError(t, err)
		require.True(t, permission.Can(orgpermission.AuditLogsActionRead, orgpermission.SubjectAuditLogs, nil))
		require.False(t, permission.Can(orgpermission.MemberActionRead, orgpermission.SubjectMember, nil))
		require.True(t, permission.HasRole("auditor"))
		require.False(t, permission.HasBuiltInRole("auditor"))
	})

	t.Run("applies a role held through a group", func(t *testing.T) {
		f := arrange()
		userID := f.grants.NewUser()
		groupID := f.grants.NewGroup(f.orgID)
		f.grants.AddToGroup(groupID, accesscontrol.Actor{Kind: accesscontrol.ActorUser, ID: userID})
		f.grants.AddMembership(accesscontrol.OrgScope(f.orgID), accesscontrol.Actor{Kind: accesscontrol.ActorGroup, ID: groupID}, true, accesscontroltest.RoleSeed{Role: orgpermission.RoleAdmin})

		permission, err := f.service.GetOrgPermission(ctx, f.user(userID), f.orgID, orgpermission.ScopeAny)

		require.NoError(t, err)
		require.True(t, permission.Can(orgpermission.MemberActionCreate, orgpermission.SubjectMember, nil))
	})

	t.Run("refuses an actor with no membership with the legacy message", func(t *testing.T) {
		f := arrange()

		_, err := f.service.GetOrgPermission(ctx, f.user(f.grants.NewUser()), f.orgID, orgpermission.ScopeAny)

		requireMessage(t, err, 403, "ForbiddenError", "You are not a member of this organization with ID "+f.orgID.String()+". Please assign this user to the organization with the appropriate permissions, then try again.")
	})

	t.Run("refuses an org other than the one the session is scoped to, before the membership", func(t *testing.T) {
		f := arrange()
		actor := f.user(f.grants.NewUser())
		otherOrg := uuid.New()

		_, err := f.service.GetOrgPermission(ctx, actor, otherOrg, orgpermission.ScopeAny)

		requireMessage(t, err, 403, "ForbiddenError", "Your token is scoped to organization with ID "+f.orgID.String()+", but this resource belongs to a different organization.")
	})

	t.Run("refuses a sub-org for a parent-only operation and a root org for a child-only one", func(t *testing.T) {
		f := arrange()
		rootActor := f.userWithRole(orgpermission.RoleAdmin)
		subActor := *rootActor
		subActor.RootOrgID = uuid.New()

		_, err := f.service.GetOrgPermission(ctx, &subActor, f.orgID, orgpermission.ScopeParentOrganization)
		requireMessage(t, err, 403, "ForbiddenError", "Child organization cannot do this operation")
		_, err = f.service.GetOrgPermission(ctx, rootActor, f.orgID, orgpermission.ScopeChildOrganization)
		requireMessage(t, err, 403, "ForbiddenError", "Parent organization cannot do this operation")
		_, err = f.service.GetOrgPermission(ctx, rootActor, f.orgID, orgpermission.ScopeParentOrganization)
		require.NoError(t, err)
	})

	t.Run("refuses an org role slug it does not know", func(t *testing.T) {
		f := arrange()

		_, err := f.service.GetOrgPermission(ctx, f.userWithRole("owner"), f.orgID, orgpermission.ScopeAny)

		requireMessage(t, err, 404, "OrgRoleInvalid", "Organization role 'owner' not found")
	})

	t.Run("leaves an admin's delegated OAuth token with nothing but what its scopes allow", func(t *testing.T) {
		f := arrange()
		actor := f.userWithRole(orgpermission.RoleAdmin)
		actor.OAuthClientID = "client"
		actor.OAuthScopes = []string{"secrets:read"}

		readOnly, err := f.service.GetOrgPermission(ctx, actor, f.orgID, orgpermission.ScopeAny)
		require.NoError(t, err)
		actor.OAuthScopes = []string{"secrets:write"}
		writer, err := f.service.GetOrgPermission(ctx, actor, f.orgID, orgpermission.ScopeAny)
		require.NoError(t, err)

		require.False(t, readOnly.Can(orgpermission.MemberActionRead, orgpermission.SubjectMember, nil))
		require.False(t, readOnly.HasRole(orgpermission.RoleAdmin))
		require.True(t, writer.Can(orgpermission.ProjectActionCreate, orgpermission.SubjectProject, nil))
		require.True(t, writer.Can(orgpermission.OrgActionCreate, orgpermission.SubjectWorkspace, nil))
		require.True(t, writer.Can(orgpermission.GatewayActionAttachGateways, orgpermission.SubjectGateway, nil))
		require.False(t, writer.Can(orgpermission.MemberActionCreate, orgpermission.SubjectMember, nil))
	})

	t.Run("refuses a machine principal that is neither a user nor an identity", func(t *testing.T) {
		f := arrange()
		actor := f.userWithRole(orgpermission.RoleAdmin)
		actor.Actor = auth.ActorTypeService

		_, err := f.service.GetOrgPermission(ctx, actor, f.orgID, orgpermission.ScopeAny)

		requireMessage(t, err, 400, "Get permission", "Invalid actor provided")
	})

	t.Run("leaves out a temporary role that has ended", func(t *testing.T) {
		f := arrange()
		userID := f.grants.NewUser()
		ended := time.Now().Add(-time.Hour)
		f.grants.AddMembership(accesscontrol.OrgScope(f.orgID), accesscontrol.Actor{Kind: accesscontrol.ActorUser, ID: userID}, true,
			accesscontroltest.RoleSeed{Role: orgpermission.RoleMember},
			accesscontroltest.RoleSeed{Role: orgpermission.RoleAdmin, IsTemporary: true, EndsAt: &ended})

		permission, err := f.service.GetOrgPermission(ctx, f.user(userID), f.orgID, orgpermission.ScopeAny)

		require.NoError(t, err)
		require.False(t, permission.Can(orgpermission.MemberActionCreate, orgpermission.SubjectMember, nil))
		require.False(t, permission.HasRole(orgpermission.RoleAdmin))
	})
}

func TestCanBypassSso(t *testing.T) {
	ctx := context.Background()
	f := arrange()
	admin := f.userWithRole(orgpermission.RoleAdmin)
	member := f.userWithRole(orgpermission.RoleMember)

	adminCan, err := f.service.CanBypassSso(ctx, admin.ActorID, f.orgID)
	require.NoError(t, err)
	memberCan, err := f.service.CanBypassSso(ctx, member.ActorID, f.orgID)
	require.NoError(t, err)
	strangerCan, err := f.service.CanBypassSso(ctx, f.grants.NewUser(), f.orgID)
	require.NoError(t, err)

	require.True(t, adminCan)
	require.False(t, memberCan)
	require.False(t, strangerCan)
}

func TestPermissionByRoles(t *testing.T) {
	ctx := context.Background()

	t.Run("gives each built-in slug its rules", func(t *testing.T) {
		f := arrange()

		roles, err := f.service.PermissionByRoles(ctx, f.orgID, []string{orgpermission.RoleAdmin, orgpermission.RoleNoAccess, orgpermission.RoleCustom}, false)

		require.NoError(t, err)
		require.Len(t, roles, 3)
		require.True(t, roles[0].Permission.Can(orgpermission.MemberActionCreate, orgpermission.SubjectMember, nil))
		require.Empty(t, roles[1].Permission.Rules())
		require.Empty(t, roles[2].Permission.Rules())
		require.Nil(t, roles[0].Role)
	})

	t.Run("refuses a slug with no role, or drops it when told to", func(t *testing.T) {
		f := arrange()

		_, err := f.service.PermissionByRoles(ctx, f.orgID, []string{"ghost"}, false)
		require.Error(t, err)
		held, err := f.service.HeldRolePermissions(ctx, f.orgID, []string{"ghost", orgpermission.RoleMember})
		require.NoError(t, err)
		require.Len(t, held, 1)
	})

	t.Run("bounds nothing when only no-access is granted", func(t *testing.T) {
		f := arrange()

		bounded, err := f.service.BoundedRolePermissions(ctx, f.orgID, []string{orgpermission.RoleNoAccess})

		require.NoError(t, err)
		require.Empty(t, bounded)
	})
}

func TestGrantPermissions(t *testing.T) {
	ctx := context.Background()
	f := arrange()
	userID := f.grants.NewUser()
	member := accesscontrol.Actor{Kind: accesscontrol.ActorUser, ID: userID}
	groupID := f.grants.NewGroup(f.orgID)
	f.grants.AddToGroup(groupID, member)
	f.grants.AddMembership(accesscontrol.OrgScope(f.orgID), member, true, accesscontroltest.RoleSeed{Role: orgpermission.RoleMember}, accesscontroltest.RoleSeed{Role: orgpermission.RoleNoAccess})
	f.grants.AddMembership(accesscontrol.OrgScope(f.orgID), accesscontrol.Actor{Kind: accesscontrol.ActorGroup, ID: groupID}, true, accesscontroltest.RoleSeed{Role: orgpermission.RoleAdmin}, accesscontroltest.RoleSeed{Role: orgpermission.RoleMember})

	permissions, err := f.service.GrantPermissions(ctx, member, "ada", f.orgID)

	require.NoError(t, err)
	require.Len(t, permissions, 2)
}
