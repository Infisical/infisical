package server

import (
	"errors"
	"net/http"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/casl"
	orgpermission "github.com/infisical/api/internal/platform/permission/org"
)

func grantPermissionsOf(t *testing.T, grants ...orgRole) []casl.RolePermission {
	t.Helper()
	out := make([]casl.RolePermission, 0, len(grants))
	for _, grant := range grants {
		rules, err := orgGrantRules(grant)
		require.NoError(t, err)
		out = append(out, casl.RolePermission{Permission: casl.MustAbility(rules)})
	}
	return out
}

func TestActorOrgPermission_LegacyBoundary(t *testing.T) {
	actor := &auth.Identity{ActorID: uuid.New()}
	check := casl.BoundsCheck{Actions: []string{"edit-auth"}, Subject: identitySubject, Message: "Failed to update identity auth"}
	identityReader := `[["read","identity"]]`
	tokenManager := `[["read,create-token","identity"]]`

	member, err := actorOrgPermission(actor, []orgRole{{Role: orgpermission.RoleMember}})
	require.NoError(t, err)
	require.NoError(t, member.AssertOutranks(check, grantPermissionsOf(t, orgRole{Role: orgpermission.RoleMember})))
	require.NoError(t, member.AssertOutranks(check, nil))
	require.NoError(t, member.AssertOutranks(check, grantPermissionsOf(t, orgRole{Role: orgpermission.RoleCustom, Permissions: &identityReader})))

	err = member.AssertOutranks(check, grantPermissionsOf(t, orgRole{Role: orgpermission.RoleAdmin}))
	var refusal *errutil.Error
	require.True(t, errors.As(err, &refusal))
	require.Equal(t, http.StatusForbidden, refusal.Status)
	require.Equal(t, casl.PermissionBoundaryErrorName, refusal.Name)
	require.Equal(t, "Failed to update identity auth. Actor privilege level is not high enough to perform this action", refusal.Message)

	err = member.AssertOutranks(check, grantPermissionsOf(t, orgRole{Role: orgpermission.RoleCustom, Permissions: &tokenManager}))
	require.True(t, errors.As(err, &refusal))
	require.Equal(t, casl.PermissionBoundaryErrorName, refusal.Name)

	custom, err := actorOrgPermission(actor, []orgRole{{Role: orgpermission.RoleMember}, {Role: orgpermission.RoleCustom, Permissions: &tokenManager}})
	require.NoError(t, err)
	require.NoError(t, custom.AssertOutranks(check, grantPermissionsOf(t, orgRole{Role: orgpermission.RoleCustom, Permissions: &tokenManager})))

	admin, err := actorOrgPermission(actor, []orgRole{{Role: orgpermission.RoleAdmin}})
	require.NoError(t, err)
	require.NoError(t, admin.AssertOutranks(check, grantPermissionsOf(t, orgRole{Role: orgpermission.RoleAdmin})))
}

func TestActorOrgPermission_NoAccessHoldsNothing(t *testing.T) {
	actor := &auth.Identity{ActorID: uuid.New()}
	noAccess, err := actorOrgPermission(actor, []orgRole{{Role: orgpermission.RoleNoAccess}})
	require.NoError(t, err)
	require.False(t, noAccess.Can("read", identitySubject, nil))
	check := casl.BoundsCheck{Actions: []string{"grant-privileges"}, Subject: identitySubject, Message: "Failed to create identity"}
	require.Error(t, noAccess.AssertCanGrant(check, grantPermissionsOf(t, orgRole{Role: orgpermission.RoleMember})))
}

func TestOrgGrantRules_RejectsMalformedCustomRules(t *testing.T) {
	malformed := `{"not":"packed"}`
	_, err := orgGrantRules(orgRole{Role: orgpermission.RoleCustom, Permissions: &malformed})
	require.Error(t, err)
}
