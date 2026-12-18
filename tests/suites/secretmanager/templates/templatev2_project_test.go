package templates_test

import (
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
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
