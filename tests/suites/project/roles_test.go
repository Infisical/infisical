package project_test

import (
	"bytes"
	"encoding/json"
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/fakes/license"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/stretchr/testify/require"
)

func roleBody(t *testing.T, v any) *bytes.Reader {
	t.Helper()
	raw, err := json.Marshal(v)
	require.NoError(t, err)
	return bytes.NewReader(raw)
}

func listedRoleSlugs(t *testing.T, tn *harness.Tenant, proj *fixture.Project) []string {
	t.Helper()
	res, err := tn.Admin.API.ListProjectRolesV1WithResponse(t.Context(), proj.ID)
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "listing roles returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	slugs := make([]string, 0, len(res.JSON200.Roles))
	for _, role := range res.JSON200.Roles {
		slugs = append(slugs, role.Slug)
	}
	return slugs
}

func TestProjectRole(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should create, read, rename and delete a custom role, listed after the built-in roles", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))

		// Action
		created, err := tn.Admin.API.CreateProjectRoleV1WithBodyWithResponse(t.Context(), proj.ID, "application/json",
			roleBody(t, map[string]any{"slug": "reader", "name": "Reader", "permissions": readSecretsRule}))
		require.NoError(t, err)
		require.NotNilf(t, created.JSON200, "creating the role returned %d: %s", created.StatusCode(), apierr.Body(created.Body))
		roleID := created.JSON200.Role.Id
		bySlug, err := tn.Admin.API.GetProjectRoleBySlugV1WithResponse(t.Context(), proj.ID, "reader")
		require.NoError(t, err)
		byID, err := tn.Admin.API.GetProjectRoleByIdV1WithResponse(t.Context(), roleID)
		require.NoError(t, err)
		renamed, err := tn.Admin.API.UpdateProjectRoleV1WithBodyWithResponse(t.Context(), proj.ID, roleID.String(),
			"application/json", roleBody(t, map[string]any{"name": "Secret reader"}))
		require.NoError(t, err)
		listedBeforeDelete := listedRoleSlugs(t, tn, proj)
		deleted, err := tn.Admin.API.DeleteProjectRoleV1WithResponse(t.Context(), proj.ID, roleID.String())
		require.NoError(t, err)

		// Assert
		require.NotNilf(t, bySlug.JSON200, "reading by slug returned %d: %s", bySlug.StatusCode(), apierr.Body(bySlug.Body))
		require.Equal(t, roleID, bySlug.JSON200.Role.Id)
		require.Len(t, bySlug.JSON200.Role.Permissions, 1)
		require.NotNilf(t, byID.JSON200, "reading by id returned %d: %s", byID.StatusCode(), apierr.Body(byID.Body))
		require.Equal(t, proj.ID, byID.JSON200.Role.ProjectId)
		require.NotNilf(t, renamed.JSON200, "renaming returned %d: %s", renamed.StatusCode(), apierr.Body(renamed.Body))
		require.Equal(t, "Secret reader", renamed.JSON200.Role.Name)
		require.Equal(t, "reader", renamed.JSON200.Role.Slug)
		require.Equal(t, []string{"admin", "member", "viewer", "no-access", "reader"}, listedBeforeDelete)
		require.NotNilf(t, deleted.JSON200, "deleting returned %d: %s", deleted.StatusCode(), apierr.Body(deleted.Body))
		require.Equal(t, []string{"admin", "member", "viewer", "no-access"}, listedRoleSlugs(t, tn, proj))
	})

	t.Run("should refuse a custom role without RBAC on the plan and store none", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t, harness.WithPlan(license.Enterprise().Without(license.RBAC)))
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))

		// Action
		res, err := tn.Admin.API.CreateProjectRoleV1WithBodyWithResponse(t.Context(), proj.ID, "application/json",
			roleBody(t, map[string]any{"slug": "reader", "name": "Reader", "permissions": readSecretsRule}))

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusBadRequest, res.StatusCode(), "creating the role: %s", apierr.Body(res.Body))
		require.Equal(t,
			"Failed to create custom role due to plan RBAC restriction. Upgrade to Infisical Enterprise plan to create custom roles.",
			apierr.Message(res.Body))
		require.Equal(t, []string{"admin", "member", "viewer", "no-access"}, listedRoleSlugs(t, tn, proj))
	})

	t.Run("should refuse a project member who may not manage roles", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		viewer := proj.NewUser(t, fixture.WithRoles("viewer"))

		// Action
		res, err := viewer.API.CreateProjectRoleV1WithBodyWithResponse(t.Context(), proj.ID, "application/json",
			roleBody(t, map[string]any{"slug": "reader", "name": "Reader", "permissions": readSecretsRule}))

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusForbidden, res.StatusCode(), "creating the role: %s", apierr.Body(res.Body))
		require.Equal(t, []string{"admin", "member", "viewer", "no-access"}, listedRoleSlugs(t, tn, proj))
	})

	t.Run("should refuse deleting a role a member still holds", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		proj.NewRole(t, "reader", fixture.Permission{Subject: "secrets", Action: []string{"read"}})
		proj.NewUser(t, fixture.WithRoles("reader"))
		role, err := tn.Admin.API.GetProjectRoleBySlugV1WithResponse(t.Context(), proj.ID, "reader")
		require.NoError(t, err)
		require.NotNilf(t, role.JSON200, "reading the role returned %d: %s", role.StatusCode(), apierr.Body(role.Body))

		// Action
		res, err := tn.Admin.API.DeleteProjectRoleV1WithResponse(t.Context(), proj.ID, role.JSON200.Role.Id.String())

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusBadRequest, res.StatusCode(), "deleting the role: %s", apierr.Body(res.Body))
		require.Equal(t,
			"Role is assigned to 1 identity membership. Re-assign membership role to delete this role.",
			apierr.Message(res.Body))
	})

	t.Run("should not find another org's project role by id", func(t *testing.T) {
		t.Parallel()

		// Setup
		owner := h.NewTenant(t)
		proj := fixture.NewProject(t, owner, fixture.WithProjectType("secret-manager"))
		proj.NewRole(t, "reader", fixture.Permission{Subject: "secrets", Action: []string{"read"}})
		role, err := owner.Admin.API.GetProjectRoleBySlugV1WithResponse(t.Context(), proj.ID, "reader")
		require.NoError(t, err)
		require.NotNilf(t, role.JSON200, "reading the role returned %d: %s", role.StatusCode(), apierr.Body(role.Body))
		other := h.NewTenant(t)

		// Action
		res, err := other.Admin.API.GetProjectRoleByIdV1WithResponse(t.Context(), role.JSON200.Role.Id)

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusNotFound, res.StatusCode(), "reading the role: %s", apierr.Body(res.Body))
	})

	t.Run("should answer the deprecated v2 list and slug routes like the v1 ones", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		proj.NewRole(t, "reader", fixture.Permission{Subject: "secrets", Action: []string{"read"}})

		// Action
		listed, err := tn.Admin.API.ListProjectRolesWithResponse(t.Context(), proj.ID)
		require.NoError(t, err)
		bySlug, err := tn.Admin.API.GetProjectRoleBySlugWithResponse(t.Context(), proj.ID, "admin")
		require.NoError(t, err)

		// Assert
		require.NotNilf(t, listed.JSON200, "listing returned %d: %s", listed.StatusCode(), apierr.Body(listed.Body))
		slugs := []string{}
		for _, role := range listed.JSON200.Roles {
			slugs = append(slugs, role.Slug)
		}
		require.Equal(t, []string{"admin", "member", "viewer", "no-access", "reader"}, slugs)
		require.NotNilf(t, bySlug.JSON200, "reading admin returned %d: %s", bySlug.StatusCode(), apierr.Body(bySlug.Body))
		require.Equal(t, "admin", bySlug.JSON200.Role.Slug)
	})
}
