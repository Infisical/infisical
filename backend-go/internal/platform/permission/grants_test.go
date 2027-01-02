package permission

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	accesscontrol "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/permission/project"
)

func heldGrants(roles []accesscontrol.RoleAssignmentRecord, privileges ...accesscontrol.HeldPrivilege) accesscontrol.ActorGrants {
	membership := accesscontrol.RestoreHeldMembership(accesscontrol.HeldMembershipRecord{
		ID: uuid.New(), Actor: accesscontrol.Actor{Kind: accesscontrol.ActorUser, ID: uuid.New()}, IsActive: true, Roles: roles,
	})
	return accesscontrol.RestoreActorGrants([]accesscontrol.HeldMembership{membership}, privileges, nil, "")
}

func TestRolesFromGrants_BuiltInBySlugCustomByItsRulesExpiredLeftOut(t *testing.T) {
	t.Parallel()

	now := time.Now()
	expired, live := now.Add(-time.Minute), now.Add(time.Minute)
	customID := uuid.New()
	packed := []byte(`[[["read"],["secrets"]]]`)
	grants := heldGrants(
		[]accesscontrol.RoleAssignmentRecord{
			{Role: project.RoleViewer},
			{Role: project.RoleAdmin, IsTemporary: true, TemporaryAccessEndTime: &expired},
			{Role: project.RoleCustom, CustomRoleID: &customID, CustomRoleSlug: "auditor", CustomRolePermissions: packed},
		},
		accesscontrol.RestoreHeldPrivilege(accesscontrol.HeldPrivilegeRecord{ID: uuid.New(), Permissions: packed, IsTemporary: true, TemporaryAccessEndTime: &live}),
		accesscontrol.RestoreHeldPrivilege(accesscontrol.HeldPrivilegeRecord{ID: uuid.New(), Permissions: packed, IsTemporary: true, TemporaryAccessEndTime: &expired}),
	)

	roles := rolesFromGrants(grants.Active(now))

	require.Len(t, roles, 3)
	assert.Equal(t, project.RoleViewer, roles[0].Role)
	assert.Nil(t, roles[0].Permissions)
	assert.Equal(t, project.RoleCustom, roles[1].Role)
	assert.Equal(t, string(packed), *roles[1].Permissions)
	assert.Equal(t, project.RoleCustom, roles[2].Role)

	rules, parseErrors := buildProjectPermissionRules(roles)
	assert.Empty(t, parseErrors)
	assert.NotEmpty(t, rules)
}

func TestMembershipsFromGrants_KeepsEveryRoleForHasRole(t *testing.T) {
	t.Parallel()

	expired := time.Now().Add(-time.Minute)
	customID := uuid.New()
	grants := heldGrants([]accesscontrol.RoleAssignmentRecord{
		{Role: project.RoleAdmin, IsTemporary: true, TemporaryAccessEndTime: &expired},
		{Role: project.RoleCustom, CustomRoleID: &customID, CustomRoleSlug: "auditor"},
	})

	result := &GetProjectPermissionResult{Memberships: membershipsFromGrants(grants)}

	assert.True(t, result.HasRole(project.RoleAdmin))
	assert.True(t, result.HasRole("auditor"))
	assert.False(t, result.HasRole(project.RoleViewer))
}

func TestGrantHolder(t *testing.T) {
	t.Parallel()

	id := uuid.New()
	assert.Equal(t, accesscontrol.Actor{Kind: accesscontrol.ActorUser, ID: id}, grantHolder(auth.ActorTypeUser, id))
	assert.Equal(t, accesscontrol.Actor{Kind: accesscontrol.ActorIdentity, ID: id}, grantHolder(auth.ActorTypeIdentity, id))
}

func TestServiceTokenRules_EvaluateTheSameScopes(t *testing.T) {
	t.Parallel()

	rules := buildServiceTokenProjectPermission([]ServiceTokenScope{{Environment: "prod", SecretPath: "/app/**"}}, []string{"read"})
	rulesJSON, err := json.Marshal(rules)
	require.NoError(t, err)

	ability, err := faithfulAbility(rulesJSON, casl.TemplateIdentity{})
	require.NoError(t, err)

	assert.True(t, ability.Can("read", project.SubSecrets, map[string]any{"environment": "prod", "secretPath": "/app/db"}))
	assert.False(t, ability.Can("read", project.SubSecrets, map[string]any{"environment": "dev", "secretPath": "/app/db"}))
	assert.False(t, ability.Can("read", project.SubSecrets, map[string]any{"environment": "prod", "secretPath": "/other"}))
	assert.False(t, ability.Can("edit", project.SubSecrets, map[string]any{"environment": "prod", "secretPath": "/app/db"}))
}
