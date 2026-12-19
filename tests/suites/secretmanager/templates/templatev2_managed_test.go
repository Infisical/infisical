package templates_test

import (
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/stretchr/testify/require"
)

func environmentName(t *testing.T, actor *harness.Principal, projectID, slug string) string {
	t.Helper()
	res, err := actor.API.GetEnvironmentBySlugWithResponse(t.Context(), projectID, slug)
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "reading environment %s returned %d: %s", slug, res.StatusCode(), apierr.Body(res.Body))
	return res.JSON200.Environment.Name
}

func TestProjectTemplateV2_ManagedEnvironments(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should refuse renaming or deleting an environment the template manages and keep it", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		tpl := newTemplateV2(t, tn, templateV2Body([]map[string]any{env("Production", "prod", 1)}, nil))
		projectID := linkedProjectFromV2(t, tn.Admin, tpl.ID)
		envID := getTemplateLink(t, tn.Admin, projectID).EnvironmentIDs[0]
		renamed := "Prod"

		// Action
		updated, err := tn.Admin.API.UpdateEnvironmentWithResponse(t.Context(), projectID, envID,
			api.UpdateEnvironmentJSONRequestBody{Name: &renamed})
		require.NoError(t, err)
		deleted, err := tn.Admin.API.DeleteEnvironmentWithResponse(t.Context(), projectID, envID, nil)
		require.NoError(t, err)

		// Assert
		require.Equal(t, http.StatusBadRequest, updated.StatusCode())
		require.Equal(t, managedRefusal("environment", tpl.Name), updated.JSON400.Message)
		require.Equal(t, http.StatusBadRequest, deleted.StatusCode())
		require.Equal(t, managedRefusal("environment", tpl.Name), deleted.JSON400.Message)
		require.Equal(t, "Production", environmentName(t, tn.Admin, projectID, "prod"))
	})

	t.Run("should let the project rename an environment of its own", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		tpl := newTemplateV2(t, tn, templateV2Body([]map[string]any{env("Production", "prod", 1)}, nil))
		projectID := linkedProjectFromV2(t, tn.Admin, tpl.ID)
		created, err := tn.Admin.API.CreateEnvironmentWithResponse(t.Context(), projectID,
			api.CreateEnvironmentJSONRequestBody{Name: "Sandbox", Slug: "sandbox"})
		require.NoError(t, err)
		require.NotNilf(t, created.JSON200, "creating an environment returned %d: %s", created.StatusCode(), apierr.Body(created.Body))
		renamed := "Playground"

		// Action
		res, err := tn.Admin.API.UpdateEnvironmentWithResponse(t.Context(), projectID,
			created.JSON200.Environment.Id.String(), api.UpdateEnvironmentJSONRequestBody{Name: &renamed})

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusOK, res.StatusCode())
		require.Equal(t, "Playground", environmentName(t, tn.Admin, projectID, "sandbox"))
	})
}

func TestProjectTemplateV2_ManagedRoles(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should refuse changing or deleting a role the template manages and keep it", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		tpl := newTemplateV2(t, tn, templateV2Body(nil, map[string]any{
			"roles": section(map[string]any{
				"name": "Reader", "slug": "reader",
				"permissions": []map[string]any{{"subject": "secrets", "action": []string{"read"}}},
			}),
		}))
		projectID := linkedProjectFromV2(t, tn.Admin, tpl.ID)
		roleID := getTemplateLink(t, tn.Admin, projectID).RoleIDs[0]

		// Action
		updated, err := tn.Admin.API.UpdateProjectRoleV1WithBodyWithResponse(t.Context(), projectID, roleID,
			"application/json", rawJSON(t, map[string]any{"name": "Writer"}))
		require.NoError(t, err)
		deleted, err := tn.Admin.API.DeleteProjectRoleV1WithResponse(t.Context(), projectID, roleID)
		require.NoError(t, err)

		// Assert
		require.Equal(t, http.StatusBadRequest, updated.StatusCode())
		require.Equal(t, managedRefusal("role", tpl.Name), apierr.Message(updated.Body))
		require.Equal(t, http.StatusBadRequest, deleted.StatusCode())
		require.Equal(t, managedRefusal("role", tpl.Name), apierr.Message(deleted.Body))
		roles, err := tn.Admin.API.ListProjectRolesWithResponse(t.Context(), projectID)
		require.NoError(t, err)
		require.NotNil(t, roles.JSON200)
		names := map[string]string{}
		for _, r := range roles.JSON200.Roles {
			names[r.Slug] = r.Name
		}
		require.Equal(t, "Reader", names["reader"])
	})
}

func TestProjectTemplateV2_ManagedMemberships(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	arrange := func(t *testing.T) (tn *harness.Tenant, user *harness.Principal, tplName, projectID, membershipID string) {
		t.Helper()
		tn = h.NewTenant(t)
		user = tn.NewUser(t)
		tpl := newTemplateV2(t, tn, templateV2Body(nil, map[string]any{
			"users": section(map[string]any{"username": user.Email, "roles": []string{"viewer"}}),
		}))
		projectID = linkedProjectFromV2(t, tn.Admin, tpl.ID)
		return tn, user, tpl.Name, projectID, getTemplateLink(t, tn.Admin, projectID).MembershipIDs[0]
	}

	t.Run("should refuse changing the roles of or removing a membership the template manages", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn, user, tplName, projectID, membershipID := arrange(t)

		// Action
		updated, err := tn.Admin.API.UpdateProjectMembershipWithBodyWithResponse(t.Context(), projectID, membershipID,
			"application/json", rawJSON(t, map[string]any{"roles": []map[string]any{{"role": "admin", "isTemporary": false}}}))
		require.NoError(t, err)
		removed, err := tn.Admin.API.DeleteProjectMembershipWithResponse(t.Context(), projectID, membershipID)
		require.NoError(t, err)

		// Assert
		require.Equal(t, http.StatusBadRequest, updated.StatusCode())
		require.Equal(t, managedRefusal("membership", tplName), updated.JSON400.Message)
		require.Equal(t, http.StatusBadRequest, removed.StatusCode())
		require.Equal(t, managedRefusal("membership", tplName), removed.JSON400.Message)
		require.Equal(t, []string{"viewer"}, userRoles(t, tn, projectID, user))
	})

	t.Run("should still let a member the template added leave the project", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn, user, _, projectID, _ := arrange(t)

		// Action
		res, err := user.API.LeaveProjectWithResponse(t.Context(), projectID)

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, res.StatusCode(), "leaving returned %s", apierr.Body(res.Body))
		require.Nil(t, userRoles(t, tn, projectID, user))
	})
}

func TestProjectTemplateV2_ManagedIdentities(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should refuse renaming or deleting an identity the template created but save its metadata", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		tpl := newTemplateV2(t, tn, templateV2Body(nil, map[string]any{
			"identities": section(map[string]any{"identityName": "deploy-bot", "roles": []string{"member"}}),
		}))
		projectID := linkedProjectFromV2(t, tn.Admin, tpl.ID)
		identityID := getTemplateLink(t, tn.Admin, projectID).IdentityIDs[0]
		renamed := "renamed-bot"
		metadata := []struct {
			Key   string `json:"key"`
			Value string `json:"value"`
		}{{Key: "team", Value: "platform"}}

		// Action
		updated, err := tn.Admin.API.UpdateProjectMachineIdentityWithResponse(t.Context(), projectID, identityID,
			api.UpdateProjectMachineIdentityJSONRequestBody{Name: &renamed})
		require.NoError(t, err)
		deleted, err := tn.Admin.API.DeleteProjectMachineIdentityWithResponse(t.Context(), projectID, identityID)
		require.NoError(t, err)
		tagged, err := tn.Admin.API.UpdateProjectMachineIdentityWithResponse(t.Context(), projectID, identityID,
			api.UpdateProjectMachineIdentityJSONRequestBody{Metadata: &metadata})
		require.NoError(t, err)

		// Assert
		require.Equal(t, http.StatusBadRequest, updated.StatusCode())
		require.Equal(t, managedRefusal("machine identity", tpl.Name), apierr.Message(updated.Body))
		require.Equal(t, http.StatusBadRequest, deleted.StatusCode())
		require.Equal(t, managedRefusal("machine identity", tpl.Name), apierr.Message(deleted.Body))
		require.Equalf(t, http.StatusOK, tagged.StatusCode(), "saving metadata returned %s", apierr.Body(tagged.Body))
		identities, err := tn.Admin.API.ListProjectIdentityMembershipsWithResponse(t.Context(), projectID, nil)
		require.NoError(t, err)
		require.NotNil(t, identities.JSON200)
		names := []string{}
		for _, m := range identities.JSON200.IdentityMemberships {
			names = append(names, m.Identity.Name)
		}
		require.Contains(t, names, "deploy-bot")
	})
}
