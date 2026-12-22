package templates_test

import (
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/stretchr/testify/require"
)

func TestProjectTemplateV2_CreateProject(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should create the template's environments and link each one to the project", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		tpl := newTemplateV2(t, tn, templateV2Body([]map[string]any{env("Alpha", "alpha", 1), env("Beta", "beta", 2)}, nil))

		// Action
		res := newProjectFromV2(t, tn.Admin, tpl.ID, "secret-manager")

		// Assert
		require.NotNilf(t, res.JSON200, "creating the project returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
		envIDs := []string{}
		slugs := []string{}
		for _, e := range res.JSON200.Project.Environments {
			envIDs = append(envIDs, e.Id)
			slugs = append(slugs, e.Slug)
		}
		require.ElementsMatch(t, []string{"alpha", "beta"}, slugs)
		link := getTemplateLink(t, tn.Admin, res.JSON200.Project.Id)
		require.NotNil(t, link)
		require.Equal(t, tpl.Name, link.TemplateName)
		require.ElementsMatch(t, envIDs, link.EnvironmentIDs)
	})

	t.Run("should link the memberships the template adds but not the creator's own", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		user := tn.NewUser(t)
		tpl := newTemplateV2(t, tn, templateV2Body(nil, map[string]any{
			"users": section(map[string]any{"username": user.Email, "roles": []string{"viewer"}}),
		}))

		// Action
		projectID := linkedProjectFromV2(t, tn.Admin, tpl.ID)

		// Assert
		memberships, err := tn.Admin.API.ListProjectMembershipsWithResponse(t.Context(), projectID)
		require.NoError(t, err)
		require.NotNil(t, memberships.JSON200)
		byUser := map[string]string{}
		for _, m := range memberships.JSON200.Memberships {
			byUser[m.UserId.String()] = m.Id.String()
		}
		require.Equal(t, []string{byUser[user.ID.String()]}, getTemplateLink(t, tn.Admin, projectID).MembershipIDs)
		require.NotContains(t, getTemplateLink(t, tn.Admin, projectID).MembershipIDs, byUser[tn.Admin.ID.String()])
	})

	t.Run("should create the template's roles and identities and link them to the project", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		tpl := newTemplateV2(t, tn, templateV2Body(nil, map[string]any{
			"roles": section(map[string]any{
				"name": "Reader", "slug": "reader",
				"permissions": []map[string]any{{"subject": "secrets", "action": []string{"read"}}},
			}),
			"identities": section(map[string]any{"identityName": "deploy-bot", "roles": []string{"reader"}}),
		}))

		// Action
		projectID := linkedProjectFromV2(t, tn.Admin, tpl.ID)

		// Assert
		link := getTemplateLink(t, tn.Admin, projectID)
		require.Len(t, link.RoleIDs, 1)
		require.Len(t, link.IdentityIDs, 1)
		roles, err := tn.Admin.API.ListProjectRolesWithResponse(t.Context(), projectID)
		require.NoError(t, err)
		require.NotNil(t, roles.JSON200)
		roleIDs := map[string]string{}
		for _, r := range roles.JSON200.Roles {
			roleIDs[r.Slug] = r.Id.String()
		}
		require.Equal(t, link.RoleIDs[0], roleIDs["reader"])
		identities, err := tn.Admin.API.ListProjectIdentityMembershipsWithResponse(t.Context(), projectID, nil)
		require.NoError(t, err)
		require.NotNil(t, identities.JSON200)
		names := map[string]string{}
		for _, m := range identities.JSON200.IdentityMemberships {
			names[m.Identity.Id.String()] = m.Identity.Name
		}
		require.Equal(t, "deploy-bot", names[link.IdentityIDs[0]])
	})

	t.Run("should refuse a project that names both a legacy template and a template ID", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		tpl := newTemplateV2(t, tn, templateV2Body(nil, nil))
		legacy := "some-legacy-template"
		before := projectCount(t, tn)

		// Action
		res, err := tn.Admin.API.CreateProjectWithResponse(t.Context(), api.CreateProjectJSONRequestBody{
			ProjectName:  "p-" + id.Short(),
			Template:     &legacy,
			TemplateV2Id: &tpl.ID,
		})

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusBadRequest, res.StatusCode())
		require.Equal(t, `Send either "template" or "templateV2Id", not both.`, apierr.Message(res.Body))
		require.Equal(t, before, projectCount(t, tn))
	})

	t.Run("should refuse the built-in default template by ID and point to creating without a template", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		before := projectCount(t, tn)

		// Action
		res := newProjectFromV2(t, tn.Admin, defaultTemplateV2ID(t, tn.Admin), "secret-manager")

		// Assert
		require.Equal(t, http.StatusBadRequest, res.StatusCode())
		require.Equal(t,
			"To use Infisical's built-in default project template, create the project without a template.",
			apierr.Message(res.Body))
		require.Equal(t, before, projectCount(t, tn))
	})

	t.Run("should refuse a template for a project that isn't Secrets Management and create no project", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		tpl := newTemplateV2(t, tn, templateV2Body(nil, nil))
		before := projectCount(t, tn)

		// Action
		res := newProjectFromV2(t, tn.Admin, tpl.ID, "kms")

		// Assert
		require.Equal(t, http.StatusBadRequest, res.StatusCode())
		require.Equal(t, "Project templates can only be used for Secrets Management projects.", res.JSON400.Message)
		require.Equal(t, before, projectCount(t, tn))
	})

	t.Run("should report no template link for a project created without one", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newProjectFrom(t, tn.Admin, "default")

		// Action
		link := getTemplateLink(t, tn.Admin, proj.ID)

		// Assert
		require.Nil(t, link)
	})
}

func TestProjectTemplateV2_Permissions(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should refuse an org member without the template permissions and create nothing", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		member := tn.NewUser(t, harness.OrgRole("member"))

		// Action
		res := requestTemplateV2(t, member, templateV2Body(nil, nil))

		// Assert
		require.Equal(t, http.StatusForbidden, res.StatusCode())
		require.Equal(t, []string{"default"}, templateV2Names(t, tn.Admin))
	})
}
