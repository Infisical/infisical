package folderaccess_test

import (
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/fixture/secretmanager"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/stretchr/testify/require"
)

func addIdentityAs(t *testing.T, actor *harness.Principal, proj *fixture.Project, target *harness.Principal, role string) *api.CreateProjectIdentityMembershipResponse {
	t.Helper()
	var item api.CreateProjectIdentityMembershipJSONBody_Roles_Item
	require.NoError(t, item.FromCreateProjectIdentityMembershipJSONBodyRoles0(
		api.CreateProjectIdentityMembershipJSONBodyRoles0{Role: role}))
	res, err := actor.API.CreateProjectIdentityMembershipWithResponse(t.Context(), proj.ID, target.ID.String(),
		api.CreateProjectIdentityMembershipJSONRequestBody{Roles: &[]api.CreateProjectIdentityMembershipJSONBody_Roles_Item{item}})
	require.NoError(t, err)
	return res
}

func projectIdentityIDs(t *testing.T, proj *fixture.Project) []string {
	t.Helper()
	res, err := proj.Tenant().Admin.API.ListProjectIdentityMembershipsWithResponse(t.Context(), proj.ID, nil)
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "listing the project's identities returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	ids := []string{}
	for _, m := range res.JSON200.IdentityMemberships {
		ids = append(ids, m.IdentityId)
	}
	return ids
}

func TestFolderAccess_MembershipBounds(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should let a Member whose folder grant narrows its secret rights give another identity the Member role", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj := newProject(t, h.NewTenant(t))
		secretmanager.CreateFolder(t, proj, "dev", "/read-only")
		proj.NewRole(t, "identity-manager", fixture.Permission{
			Subject: "identity", Action: []string{"read", "create", "edit", "grant-privileges"},
		})
		actor := proj.NewMachineIdentity(t, fixture.WithRoles("member", "identity-manager"))
		secretmanager.GrantFolderAccess(t, proj, actor, at("/read-only"), secretmanager.FolderRead)
		target := proj.Tenant().NewMachineIdentity(t)

		// Action
		res := addIdentityAs(t, actor, proj, target, "member")

		// Assert
		require.Equalf(t, http.StatusOK, res.StatusCode(), "adding the identity: %s", apierr.Body(res.Body))
		require.Contains(t, projectIdentityIDs(t, proj), target.ID.String())
	})

	t.Run("should refuse a Member with a folder grant but no grant-privileges action and not add the identity", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj := newProject(t, h.NewTenant(t))
		secretmanager.CreateFolder(t, proj, "dev", "/read-only")
		proj.NewRole(t, "identity-editor", fixture.Permission{
			Subject: "identity", Action: []string{"read", "create", "edit"},
		})
		actor := proj.NewMachineIdentity(t, fixture.WithRoles("member", "identity-editor"))
		secretmanager.GrantFolderAccess(t, proj, actor, at("/read-only"), secretmanager.FolderRead)
		target := proj.Tenant().NewMachineIdentity(t)

		// Action
		res := addIdentityAs(t, actor, proj, target, "member")

		// Assert
		require.Equalf(t, http.StatusForbidden, res.StatusCode(), "adding the identity: %s", apierr.Body(res.Body))
		require.Equal(t, "Failed to create identity project membership. Permission denied: assign-role on identity. "+
			"Check that the actor's role grants this permission and that all permission conditions are met.", apierr.Message(res.Body))
		require.NotContains(t, projectIdentityIDs(t, proj), target.ID.String())
	})
}
