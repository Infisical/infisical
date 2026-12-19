package templates_test

import (
	"encoding/json"
	"fmt"
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/stretchr/testify/require"
)

func TestProjectTemplateV2_Save(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should save a change at the next revision and keep the environment's id when it is renamed", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		tpl := newTemplateV2(t, tn, templateV2Body([]map[string]any{env("Dev", "dev", 1)}, nil))
		body := templateV2Body([]map[string]any{{
			"id": tpl.Environments.Items[0].ID, "name": "Development", "slug": "development", "position": 1,
		}}, nil)
		body["name"], body["revision"] = tpl.Name, tpl.Revision

		// Action
		res := updateTemplateV2(t, tn.Admin, tpl.ID, body)

		// Assert
		require.Equal(t, http.StatusOK, res.StatusCode())
		saved := getTemplateV2(t, tn, tpl.ID)
		require.Equal(t, tpl.Revision+1, saved.Revision)
		require.Len(t, saved.Environments.Items, 1)
		require.Equal(t, tpl.Environments.Items[0].ID, saved.Environments.Items[0].ID)
		require.Equal(t, "development", saved.Environments.Items[0].Slug)
	})

	t.Run("should accept a template sent back as it was read, with the identity it creates", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		tpl := newTemplateV2(t, tn, templateV2Body(nil, map[string]any{
			"identities": section(map[string]any{"identityName": "deploy-bot", "roles": []string{"member"}}),
		}))
		read, err := tn.Admin.API.GetProjectTemplateV2WithResponse(t.Context(), tpl.ID)
		require.NoError(t, err)
		var got struct {
			ProjectTemplate map[string]any `json:"projectTemplate"`
		}
		require.NoError(t, json.Unmarshal(read.Body, &got))
		body := map[string]any{"revision": tpl.Revision, "name": tpl.Name}
		for _, key := range []string{"environments", "accessControl"} {
			body[key] = got.ProjectTemplate[key]
		}

		// Action
		res := updateTemplateV2(t, tn.Admin, tpl.ID, body)

		// Assert
		require.Equalf(t, http.StatusOK, res.StatusCode(), "saving the template back returned %s", apierr.Body(res.Body))
		var saved struct {
			ProjectTemplate struct {
				AccessControl struct {
					Identities struct {
						Items []struct {
							IdentityName string `json:"identityName"`
						} `json:"items"`
					} `json:"identities"`
				} `json:"accessControl"`
			} `json:"projectTemplate"`
		}
		require.NoError(t, json.Unmarshal(res.Body, &saved))
		require.Len(t, saved.ProjectTemplate.AccessControl.Identities.Items, 1)
		require.Equal(t, "deploy-bot", saved.ProjectTemplate.AccessControl.Identities.Items[0].IdentityName)
	})

	t.Run("should refuse renaming a role's slug in the save that takes it off its members and keep the template", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		tpl, user := newTemplateWithHeldRole(t, tn)
		body := heldRoleBody(tpl, user.Email, "viewer", "releaser")

		// Action
		res := updateTemplateV2(t, tn.Admin, tpl.ID, body)

		// Assert
		require.Equal(t, http.StatusBadRequest, res.StatusCode())
		require.Equal(t, `Role "deployer" can't change its slug to "releaser" while users, groups or machine identities hold it.`, res.JSON400.Message)
		require.Equal(t, "deployer", getTemplateV2(t, tn, tpl.ID).AccessControl.Roles.Items[0].Slug)
	})

	t.Run("should rename a role's slug once the save taking it off its members has gone through", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		tpl, user := newTemplateWithHeldRole(t, tn)
		removed := updateTemplateV2(t, tn.Admin, tpl.ID, heldRoleBody(tpl, user.Email, "viewer", "deployer"))
		require.Equalf(t, http.StatusOK, removed.StatusCode(), "taking the role off returned %s", apierr.Body(removed.Body))
		afterRemoval := getTemplateV2(t, tn, tpl.ID)

		// Action
		res := updateTemplateV2(t, tn.Admin, tpl.ID, heldRoleBody(afterRemoval, user.Email, "viewer", "releaser"))

		// Assert
		require.Equalf(t, http.StatusOK, res.StatusCode(), "renaming returned %s", apierr.Body(res.Body))
		require.Equal(t, "releaser", getTemplateV2(t, tn, tpl.ID).AccessControl.Roles.Items[0].Slug)
	})

	t.Run("should refuse an update based on an older revision and keep the newer save", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		tpl := newTemplateV2(t, tn, templateV2Body(nil, nil))
		first := templateV2Body([]map[string]any{env("First", "first", 1)}, nil)
		first["name"], first["revision"] = tpl.Name, tpl.Revision
		require.Equal(t, http.StatusOK, updateTemplateV2(t, tn.Admin, tpl.ID, first).StatusCode())
		stale := templateV2Body([]map[string]any{env("Stale", "stale", 1)}, nil)
		stale["name"], stale["revision"] = tpl.Name, tpl.Revision

		// Action
		res := updateTemplateV2(t, tn.Admin, tpl.ID, stale)

		// Assert
		require.Equal(t, http.StatusConflict, res.StatusCode())
		saved := getTemplateV2(t, tn, tpl.ID)
		require.Equal(t, "first", saved.Environments.Items[0].Slug)
	})

	t.Run("should refuse the name reserved for the built-in template and create nothing", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		body := templateV2Body(nil, nil)
		body["name"] = "default"

		// Action
		res := requestTemplateV2(t, tn.Admin, body)

		// Assert
		require.Equal(t, http.StatusUnprocessableEntity, res.StatusCode())
		require.Equal(t, []string{"default"}, templateV2Names(t, tn.Admin))
	})

	t.Run("should refuse a strict section and create nothing", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		body := templateV2Body(nil, nil)
		body["environments"] = map[string]any{"strict": true, "items": []map[string]any{env("Dev", "dev", 1)}}

		// Action
		res := requestTemplateV2(t, tn.Admin, body)

		// Assert
		require.Equal(t, http.StatusBadRequest, res.StatusCode())
		require.Equal(t, []string{"default"}, templateV2Names(t, tn.Admin))
	})

	t.Run("should treat a section without strict as not strict", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		body := templateV2Body(nil, nil)
		body["environments"] = map[string]any{"items": []map[string]any{env("Dev", "dev", 1)}}

		// Action
		res := requestTemplateV2(t, tn.Admin, body)

		// Assert
		require.Equalf(t, http.StatusCreated, res.StatusCode(), "creating template returned %s", apierr.Body(res.Body))
		var created struct {
			ProjectTemplate struct {
				Environments struct {
					Strict bool `json:"strict"`
				} `json:"environments"`
			} `json:"projectTemplate"`
		}
		require.NoError(t, json.Unmarshal(res.Body, &created))
		require.False(t, created.ProjectTemplate.Environments.Strict)
	})

	t.Run("should answer another organization's template as not found", func(t *testing.T) {
		t.Parallel()

		// Setup
		owner := h.NewTenant(t)
		tpl := newTemplateV2(t, owner, templateV2Body(nil, nil))
		other := h.NewTenant(t)

		// Action
		res, err := other.Admin.API.GetProjectTemplateV2WithResponse(t.Context(), tpl.ID)

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusNotFound, res.StatusCode())
		require.Equal(t, fmt.Sprintf("Could not find project template with ID %q", tpl.ID.String()), res.JSON404.Message)
	})
}

func TestProjectTemplateV2_List(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should list the built-in default first, then v2 templates, then legacy templates", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		legacy := newTemplate(t, tn, templateBody(nil))
		current := newTemplateV2(t, tn, templateV2Body(nil, nil))

		// Action
		res := listTemplatesV2(t, tn.Admin)

		// Assert
		type row struct {
			Name      string
			Version   float32
			IsDefault bool
		}
		rows := []row{}
		for _, tpl := range res.JSON200.ProjectTemplates {
			rows = append(rows, row{tpl.Name, tpl.Version, tpl.IsDefault})
		}
		require.Equal(t, []row{{"default", 2, true}, {current.Name, 2, false}, {legacy.Name, 1, false}}, rows)
	})

	t.Run("should count only the projects still linked to a template", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		tpl := newTemplateV2(t, tn, templateV2Body([]map[string]any{env("Dev", "dev", 1)}, nil))
		linkedProjectFromV2(t, tn.Admin, tpl.ID)
		linkedProjectFromV2(t, tn.Admin, tpl.ID)

		// Action
		res := listTemplatesV2(t, tn.Admin)

		// Assert
		var linked float32 = -1
		for _, row := range res.JSON200.ProjectTemplates {
			if row.Id == tpl.ID {
				linked = row.LinkedProjectCount
			}
		}
		require.Equal(t, float32(2), linked)
	})
}

func TestProjectTemplateV2_Default(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should open the built-in default read-only and refuse to change or delete it", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		defaultID := defaultTemplateV2ID(t, tn.Admin)
		body := templateV2Body(nil, nil)
		body["name"], body["revision"] = "renamed", 1

		// Action
		updated := updateTemplateV2(t, tn.Admin, defaultID, body)
		deleted, err := tn.Admin.API.DeleteProjectTemplateV2WithResponse(t.Context(), defaultID)

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusBadRequest, updated.StatusCode())
		require.Equal(t, "Infisical's built-in default project template can't be changed.", updated.JSON400.Message)
		require.Equal(t, http.StatusBadRequest, deleted.StatusCode())
		require.Equal(t, "Infisical's built-in default project template can't be deleted.", deleted.JSON400.Message)
		opened := getTemplateV2(t, tn, defaultID)
		require.True(t, opened.IsDefault)
		require.Equal(t, "default", opened.Name)
	})
}

// newTemplateWithHeldRole saves a template whose one user holds its one custom role, "deployer".
func newTemplateWithHeldRole(t *testing.T, tn *harness.Tenant) (templateV2, *harness.Principal) {
	t.Helper()
	user := tn.NewUser(t)
	tpl := newTemplateV2(t, tn, templateV2Body(nil, map[string]any{
		"roles": section(map[string]any{
			"name": "Deployer", "slug": "deployer",
			"permissions": []map[string]any{{"subject": "secrets", "action": []string{"read"}}},
		}),
		"users": section(map[string]any{"username": user.Email, "roles": []string{"deployer"}}),
	}))
	return tpl, user
}

// heldRoleBody is tpl's update with its role renamed to slug and its user holding userRole, items kept by id.
func heldRoleBody(tpl templateV2, username, userRole, slug string) map[string]any {
	body := templateV2Body(nil, map[string]any{
		"roles": section(map[string]any{
			"id": tpl.AccessControl.Roles.Items[0].ID, "name": "Deployer", "slug": slug,
			"permissions": []map[string]any{{"subject": "secrets", "action": []string{"read"}}},
		}),
		"users": section(map[string]any{
			"id": tpl.AccessControl.Users.Items[0].ID, "username": username, "roles": []string{userRole},
		}),
	})
	body["name"], body["revision"] = tpl.Name, tpl.Revision
	return body
}
