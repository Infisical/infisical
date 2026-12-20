package templates_test

import (
	"context"
	"fmt"
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/wait"
	openapi_types "github.com/oapi-codegen/runtime/types"
	"github.com/stretchr/testify/require"
)

type applyOperation struct {
	Action  string
	Section string
	Name    string
}

// saveTemplateV2 replaces the template with body and returns the revision the save produced.
func saveTemplateV2(t *testing.T, tn *harness.Tenant, tpl templateV2, body map[string]any) int {
	t.Helper()
	body["name"] = tpl.Name
	body["revision"] = tpl.Revision
	res := updateTemplateV2(t, tn.Admin, tpl.ID, body)
	require.Equalf(t, http.StatusOK, res.StatusCode(), "saving template returned %s", apierr.Body(res.Body))
	return readTemplateV2(t, res.Body).Revision
}

func previewApply(t *testing.T, tn *harness.Tenant, templateID openapi_types.UUID, revision int, projectID string) ([]applyOperation, *string) {
	t.Helper()
	res, err := tn.Admin.API.PreviewProjectTemplateV2ApplyWithResponse(t.Context(), templateID, revision)
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "previewing the apply returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	for _, project := range res.JSON200.ApplyPreview.Projects {
		if project.ProjectId != projectID {
			continue
		}
		ops := []applyOperation{}
		for _, op := range project.Operations {
			ops = append(ops, applyOperation{Action: string(op.Action), Section: string(op.Section), Name: op.Name})
		}
		return ops, project.Error
	}
	require.FailNowf(t, "project missing from the preview", "project %s", projectID)
	return nil, nil
}

// applyAndWait applies the revision and waits until the project reports the outcome of that run.
func applyAndWait(t *testing.T, tn *harness.Tenant, templateID openapi_types.UUID, revision int, projectID string) *templateLink {
	t.Helper()
	res, err := tn.Admin.API.ApplyProjectTemplateV2WithResponse(t.Context(), templateID, revision)
	require.NoError(t, err)
	require.NotNilf(t, res.JSON202, "applying the template returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	require.EqualValues(t, 1, res.JSON202.ApplyRun.ProjectCount)

	link, err := wait.For(t.Context(), func(context.Context) (*templateLink, bool, error) {
		link := getTemplateLink(t, tn.Admin, projectID)
		if link.Status == "pending" {
			return nil, false, fmt.Errorf("project %s is still pending", projectID)
		}
		return link, link.Status != "applied" || link.AppliedRevision == revision, nil
	})
	require.NoError(t, err)
	return link
}

func TestProjectTemplateV2_Apply(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should create what was added to the template in linked projects", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		user := tn.NewUser(t)
		tpl := newTemplateV2(t, tn, templateV2Body([]map[string]any{env("Development", "dev", 1)}, nil))
		projectID := linkedProjectFromV2(t, tn.Admin, tpl.ID)
		devEnv := env("Development", "dev", 1)
		devEnv["id"] = tpl.Environments.Items[0].ID
		revision := saveTemplateV2(t, tn, tpl, templateV2Body([]map[string]any{devEnv, env("QA", "qa", 2)}, map[string]any{
			"roles": section(map[string]any{
				"name": "Reader", "slug": "reader",
				"permissions": []map[string]any{{"subject": "secrets", "action": []string{"read"}}},
			}),
			"users": section(map[string]any{"username": user.Email, "roles": []string{"reader"}}),
		}))

		// Action
		ops, previewErr := previewApply(t, tn, tpl.ID, revision, projectID)
		link := applyAndWait(t, tn, tpl.ID, revision, projectID)

		// Assert
		require.Nil(t, previewErr)
		require.Equal(t, []applyOperation{
			{Action: "create", Section: "environments", Name: "QA"},
			{Action: "create", Section: "roles", Name: "Reader"},
			{Action: "create", Section: "users", Name: user.Email},
		}, ops)
		require.Equal(t, "applied", link.Status)
		require.Equal(t, "QA", environmentName(t, tn.Admin, projectID, "qa"))
		require.Len(t, link.EnvironmentIDs, 2)
		require.Len(t, link.RoleIDs, 1)
		require.Equal(t, []string{"reader"}, userRoles(t, tn, projectID, user))
	})

	t.Run("should change what the template changed and keep the same resources", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		user := tn.NewUser(t)
		tpl := newTemplateV2(t, tn, templateV2Body([]map[string]any{env("Development", "dev", 1)}, map[string]any{
			"users": section(map[string]any{"username": user.Email, "roles": []string{"viewer"}}),
		}))
		projectID := linkedProjectFromV2(t, tn.Admin, tpl.ID)
		envID := getTemplateLink(t, tn.Admin, projectID).EnvironmentIDs[0]
		renamed := env("Dev", "development", 1)
		renamed["id"] = tpl.Environments.Items[0].ID
		revision := saveTemplateV2(t, tn, tpl, templateV2Body([]map[string]any{renamed}, map[string]any{
			"users": section(map[string]any{
				"id": tpl.AccessControl.Users.Items[0].ID, "username": user.Email, "roles": []string{"admin"},
			}),
		}))

		// Action
		ops, _ := previewApply(t, tn, tpl.ID, revision, projectID)
		link := applyAndWait(t, tn, tpl.ID, revision, projectID)

		// Assert
		require.Equal(t, []applyOperation{
			{Action: "update", Section: "environments", Name: "Dev"},
			{Action: "update", Section: "users", Name: user.Email},
		}, ops)
		require.Equal(t, "applied", link.Status)
		require.Equal(t, []string{envID}, link.EnvironmentIDs)
		require.Equal(t, "Dev", environmentName(t, tn.Admin, projectID, "development"))
		require.Equal(t, []string{"admin"}, userRoles(t, tn, projectID, user))
	})

	t.Run("should take over the project's own environment with the same slug", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		tpl := newTemplateV2(t, tn, templateV2Body([]map[string]any{env("Development", "dev", 1)}, nil))
		projectID := linkedProjectFromV2(t, tn.Admin, tpl.ID)
		own, err := tn.Admin.API.CreateEnvironmentWithResponse(t.Context(), projectID,
			api.CreateEnvironmentJSONRequestBody{Name: "Quality", Slug: "qa"})
		require.NoError(t, err)
		require.NotNilf(t, own.JSON200, "creating an environment returned %d: %s", own.StatusCode(), apierr.Body(own.Body))
		devEnv := env("Development", "dev", 1)
		devEnv["id"] = tpl.Environments.Items[0].ID
		revision := saveTemplateV2(t, tn, tpl, templateV2Body([]map[string]any{devEnv, env("QA", "qa", 2)}, nil))

		// Action
		ops, _ := previewApply(t, tn, tpl.ID, revision, projectID)
		link := applyAndWait(t, tn, tpl.ID, revision, projectID)
		renamed := "Testing"
		edited, err := tn.Admin.API.UpdateEnvironmentWithResponse(t.Context(), projectID,
			own.JSON200.Environment.Id.String(), api.UpdateEnvironmentJSONRequestBody{Name: &renamed})
		require.NoError(t, err)

		// Assert
		require.Equal(t, []applyOperation{{Action: "manage", Section: "environments", Name: "QA"}}, ops)
		require.Contains(t, link.EnvironmentIDs, own.JSON200.Environment.Id.String())
		require.Equal(t, "QA", environmentName(t, tn.Admin, projectID, "qa"))
		require.Equal(t, http.StatusBadRequest, edited.StatusCode())
		require.Equal(t, managedRefusal("environment", tpl.Name), edited.JSON400.Message)
	})

	t.Run("should leave what was removed from the template in the project and let the project change it", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		tpl := newTemplateV2(t, tn, templateV2Body([]map[string]any{env("Development", "dev", 1), env("QA", "qa", 2)}, nil))
		projectID := linkedProjectFromV2(t, tn.Admin, tpl.ID)
		devEnv := env("Development", "dev", 1)
		devEnv["id"] = tpl.Environments.Items[0].ID
		revision := saveTemplateV2(t, tn, tpl, templateV2Body([]map[string]any{devEnv}, nil))

		// Action
		ops, _ := previewApply(t, tn, tpl.ID, revision, projectID)
		link := applyAndWait(t, tn, tpl.ID, revision, projectID)
		qa, err := tn.Admin.API.GetEnvironmentBySlugWithResponse(t.Context(), projectID, "qa")
		require.NoError(t, err)
		require.NotNil(t, qa.JSON200)
		renamed := "Testing"
		edited, err := tn.Admin.API.UpdateEnvironmentWithResponse(t.Context(), projectID,
			qa.JSON200.Environment.Id.String(), api.UpdateEnvironmentJSONRequestBody{Name: &renamed})
		require.NoError(t, err)

		// Assert
		require.Equal(t, []applyOperation{{Action: "unlink", Section: "environments", Name: "QA"}}, ops)
		require.Len(t, link.EnvironmentIDs, 1)
		require.Equal(t, http.StatusOK, edited.StatusCode())
	})

	t.Run("should report a project it can't apply to and leave the project as it was", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		tpl := newTemplateV2(t, tn, templateV2Body([]map[string]any{env("Development", "dev", 1)}, nil))
		projectID := linkedProjectFromV2(t, tn.Admin, tpl.ID)
		_, err := tn.Admin.API.CreateEnvironmentWithResponse(t.Context(), projectID,
			api.CreateEnvironmentJSONRequestBody{Name: "Staging", Slug: "staging"})
		require.NoError(t, err)
		taken := env("Development", "staging", 1)
		taken["id"] = tpl.Environments.Items[0].ID
		revision := saveTemplateV2(t, tn, tpl, templateV2Body([]map[string]any{taken}, nil))
		reason := `The project already has another environment with the slug "staging".`

		// Action
		ops, previewErr := previewApply(t, tn, tpl.ID, revision, projectID)
		link := applyAndWait(t, tn, tpl.ID, revision, projectID)

		// Assert
		require.Empty(t, ops)
		require.Equal(t, reason, derefOr(previewErr, ""))
		require.Equal(t, "failed", link.Status)
		require.Equal(t, reason, derefOr(link.LastError, ""))
		require.Equal(t, 1, link.AppliedRevision)
		require.Equal(t, "Development", environmentName(t, tn.Admin, projectID, "dev"))
		linked, err := tn.Admin.API.ListProjectTemplateV2ProjectsWithResponse(t.Context(), tpl.ID, nil)
		require.NoError(t, err)
		require.NotNilf(t, linked.JSON200, "listing linked projects returned %d: %s", linked.StatusCode(), apierr.Body(linked.Body))
		require.EqualValues(t, 1, linked.JSON200.TotalCount)
		require.Equal(t, projectID, linked.JSON200.Projects[0].ProjectId)
		require.Equal(t, "failed", string(linked.JSON200.Projects[0].Status))
		require.Equal(t, reason, derefOr(linked.JSON200.Projects[0].LastError, ""))
	})

	t.Run("should refuse a revision the template has moved past", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		tpl := newTemplateV2(t, tn, templateV2Body([]map[string]any{env("Development", "dev", 1)}, nil))
		linkedProjectFromV2(t, tn.Admin, tpl.ID)
		saveTemplateV2(t, tn, tpl, templateV2Body([]map[string]any{env("QA", "qa", 1)}, nil))

		// Action
		preview, err := tn.Admin.API.PreviewProjectTemplateV2ApplyWithResponse(t.Context(), tpl.ID, tpl.Revision)
		require.NoError(t, err)
		applied, err := tn.Admin.API.ApplyProjectTemplateV2WithResponse(t.Context(), tpl.ID, tpl.Revision)
		require.NoError(t, err)

		// Assert
		reason := `Project template "` + tpl.Name + `" was changed after you loaded it. Reload it and review the changes, then apply it again.`
		require.Equal(t, http.StatusConflict, preview.StatusCode())
		require.Equal(t, reason, apierr.Message(preview.Body))
		require.Equal(t, http.StatusConflict, applied.StatusCode())
		require.Equal(t, reason, apierr.Message(applied.Body))
	})

	t.Run("should refuse applying the built-in default template", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)

		// Action
		res, err := tn.Admin.API.ApplyProjectTemplateV2WithResponse(t.Context(), defaultTemplateV2ID(t, tn.Admin), 1)
		require.NoError(t, err)

		// Assert
		require.Equal(t, http.StatusBadRequest, res.StatusCode())
		require.Equal(t, "Infisical's built-in default project template isn't linked to any project, so it can't be applied.",
			res.JSON400.Message)
	})
}
