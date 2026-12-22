package templates_test

import (
	"context"
	"fmt"
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fakes/license"
	"github.com/Infisical/infisical/tests/fixture"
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
	require.EqualValues(t, 1, startApply(t, tn.Admin, templateID, revision))
	return waitForRun(t, tn, projectID, revision)
}

// startApply applies the revision as the actor and returns how many linked projects the run covers.
func startApply(t *testing.T, actor *harness.Principal, templateID openapi_types.UUID, revision int) float32 {
	t.Helper()
	res, err := actor.API.ApplyProjectTemplateV2WithResponse(t.Context(), templateID, revision)
	require.NoError(t, err)
	require.NotNilf(t, res.JSON202, "applying the template returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	return res.JSON202.ApplyRun.ProjectCount
}

// waitForRun waits until the project reports the outcome of applying the revision.
func waitForRun(t *testing.T, tn *harness.Tenant, projectID string, revision int) *templateLink {
	t.Helper()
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

// roleBody is a role item for a template save; id keeps an existing item, "" adds a new one.
func roleBody(r role, id string) map[string]any {
	body := map[string]any{"name": r.Name, "slug": r.Slug, "permissions": r.Permissions}
	if id != "" {
		body["id"] = id
	}
	return body
}

func environmentPosition(t *testing.T, actor *harness.Principal, projectID, slug string) int {
	t.Helper()
	res, err := actor.API.GetEnvironmentBySlugWithResponse(t.Context(), projectID, slug)
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "reading environment %s returned %d: %s", slug, res.StatusCode(), apierr.Body(res.Body))
	return int(res.JSON200.Environment.Position)
}

func identityNamesInProject(t *testing.T, tn *harness.Tenant, projectID string) []string {
	t.Helper()
	res, err := tn.Admin.API.ListProjectIdentityMembershipsWithResponse(t.Context(), projectID, nil)
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "listing identities returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	names := []string{}
	for _, m := range res.JSON200.IdentityMemberships {
		names = append(names, m.Identity.Name)
	}
	return names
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

	t.Run("should create the identity the template adds with its roles", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		tpl := newTemplateV2(t, tn, templateV2Body([]map[string]any{env("Development", "dev", 1)}, nil))
		projectID := linkedProjectFromV2(t, tn.Admin, tpl.ID)
		devEnv := env("Development", "dev", 1)
		devEnv["id"] = tpl.Environments.Items[0].ID
		revision := saveTemplateV2(t, tn, tpl, templateV2Body([]map[string]any{devEnv}, map[string]any{
			"identities": section(map[string]any{"identityName": "deploy-bot", "roles": []string{"viewer"}}),
		}))

		// Action
		ops, _ := previewApply(t, tn, tpl.ID, revision, projectID)
		link := applyAndWait(t, tn, tpl.ID, revision, projectID)

		// Assert
		require.Equal(t, []applyOperation{{Action: "create", Section: "identities", Name: "deploy-bot"}}, ops)
		require.Equal(t, "applied", link.Status)
		require.Len(t, link.IdentityIDs, 1)
		require.Equal(t, []string{"deploy-bot"}, identityNamesInProject(t, tn, projectID))
	})

	t.Run("should reorder the template's environments and keep the project's own environment in place", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		tpl := newTemplateV2(t, tn, templateV2Body([]map[string]any{env("Development", "dev", 1), env("Production", "prod", 2)}, nil))
		projectID := linkedProjectFromV2(t, tn.Admin, tpl.ID)
		own, err := tn.Admin.API.CreateEnvironmentWithResponse(t.Context(), projectID,
			api.CreateEnvironmentJSONRequestBody{Name: "Sandbox", Slug: "sandbox", Position: new(float32(2))})
		require.NoError(t, err)
		require.NotNilf(t, own.JSON200, "creating an environment returned %d: %s", own.StatusCode(), apierr.Body(own.Body))
		prodEnv := env("Production", "prod", 1)
		prodEnv["id"] = tpl.Environments.Items[1].ID
		devEnv := env("Development", "dev", 2)
		devEnv["id"] = tpl.Environments.Items[0].ID
		revision := saveTemplateV2(t, tn, tpl, templateV2Body([]map[string]any{prodEnv, devEnv}, nil))

		// Action
		ops, _ := previewApply(t, tn, tpl.ID, revision, projectID)
		link := applyAndWait(t, tn, tpl.ID, revision, projectID)

		// Assert
		require.ElementsMatch(t, []applyOperation{
			{Action: "update", Section: "environments", Name: "Production"},
			{Action: "update", Section: "environments", Name: "Development"},
		}, ops)
		require.Equal(t, "applied", link.Status)
		require.Equal(t, 1, environmentPosition(t, tn.Admin, projectID, "prod"))
		require.Equal(t, 2, environmentPosition(t, tn.Admin, projectID, "sandbox"))
		require.Equal(t, 3, environmentPosition(t, tn.Admin, projectID, "dev"))
	})

	t.Run("should skip a member whose organization access is turned off", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		user := tn.NewUser(t)
		tpl := newTemplateV2(t, tn, templateV2Body([]map[string]any{env("Development", "dev", 1)}, nil))
		projectID := linkedProjectFromV2(t, tn.Admin, tpl.ID)
		devEnv := env("Development", "dev", 1)
		devEnv["id"] = tpl.Environments.Items[0].ID
		revision := saveTemplateV2(t, tn, tpl, templateV2Body([]map[string]any{devEnv}, map[string]any{
			"users": section(map[string]any{"username": user.Email, "roles": []string{"viewer"}}),
		}))
		fixture.DeactivateOrgMember(t, tn, user.Email)

		// Action
		ops, _ := previewApply(t, tn, tpl.ID, revision, projectID)
		link := applyAndWait(t, tn, tpl.ID, revision, projectID)

		// Assert
		require.Empty(t, ops)
		require.Equal(t, "applied", link.Status)
		require.Empty(t, link.MembershipIDs)
		require.Nil(t, userRoles(t, tn, projectID, user))
	})

	t.Run("should report a project the plan's identity limit stops and create no identity there", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		tpl := newTemplateV2(t, tn, templateV2Body([]map[string]any{env("Development", "dev", 1)}, nil))
		projectID := linkedProjectFromV2(t, tn.Admin, tpl.ID)
		tn.NewMachineIdentity(t)
		tn.SetPlan(t, license.SeatLimited(1))
		devEnv := env("Development", "dev", 1)
		devEnv["id"] = tpl.Environments.Items[0].ID
		revision := saveTemplateV2(t, tn, tpl, templateV2Body([]map[string]any{devEnv}, map[string]any{
			"identities": section(map[string]any{"identityName": "deploy-bot", "roles": []string{"viewer"}}),
		}))

		// Action
		link := applyAndWait(t, tn, tpl.ID, revision, projectID)

		// Assert
		require.Equal(t, "failed", link.Status)
		require.Equal(t, "Failed to create identity due to identity limit reached. Upgrade plan to create more identities.",
			derefOr(link.LastError, ""))
		require.Equal(t, 1, link.AppliedRevision)
		require.Empty(t, link.IdentityIDs)
		require.Empty(t, identityNamesInProject(t, tn, projectID))
	})

	t.Run("should report a project the plan's custom role limit stops and add no role there", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		reader := readSecretsRole("reader")
		tpl := newTemplateV2(t, tn, templateV2Body(nil, map[string]any{"roles": section(roleBody(reader, ""))}))
		projectID := linkedProjectFromV2(t, tn.Admin, tpl.ID)
		tn.SetPlan(t, license.Enterprise().With(license.PlatformProjectRolesPerProjectLimit, 1))
		revision := saveTemplateV2(t, tn, tpl, templateV2Body(nil, map[string]any{
			"roles": section(roleBody(reader, tpl.AccessControl.Roles.Items[0].ID), roleBody(readSecretsRole("writer"), "")),
		}))
		reason := "The project would have 2 custom roles, more than the 1 your plan allows."

		// Action
		_, previewErr := previewApply(t, tn, tpl.ID, revision, projectID)
		link := applyAndWait(t, tn, tpl.ID, revision, projectID)

		// Assert
		require.Equal(t, reason, derefOr(previewErr, ""))
		require.Equal(t, "failed", link.Status)
		require.Equal(t, reason, derefOr(link.LastError, ""))
		require.Equal(t, 1, link.AppliedRevision)
		require.Len(t, link.RoleIDs, 1)
		roles, err := tn.Admin.API.ListProjectRolesWithResponse(t.Context(), projectID)
		require.NoError(t, err)
		require.NotNil(t, roles.JSON200)
		slugs := []string{}
		for _, r := range roles.JSON200.Roles {
			slugs = append(slugs, r.Slug)
		}
		require.Contains(t, slugs, "reader")
		require.NotContains(t, slugs, "writer")
	})

	t.Run("should report a project the plan's group limit stops and add no group there", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		platform := fixture.NewGroup(t, tn)
		ops := fixture.NewGroup(t, tn)
		tpl := newTemplateV2(t, tn, templateV2Body(nil, map[string]any{
			"groups": section(map[string]any{"slug": platform.Slug, "roles": []string{"viewer"}}),
		}))
		projectID := linkedProjectFromV2(t, tn.Admin, tpl.ID)
		tn.SetPlan(t, license.Enterprise().With(license.PlatformGroupMembershipsPerProjectLimit, 1))
		revision := saveTemplateV2(t, tn, tpl, templateV2Body(nil, map[string]any{
			"groups": section(
				map[string]any{"id": tpl.AccessControl.Groups.Items[0].ID, "slug": platform.Slug, "roles": []string{"viewer"}},
				map[string]any{"slug": ops.Slug, "roles": []string{"viewer"}},
			),
		}))
		reason := "The project would have 2 groups, more than the 1 your plan allows."

		// Action
		_, previewErr := previewApply(t, tn, tpl.ID, revision, projectID)
		link := applyAndWait(t, tn, tpl.ID, revision, projectID)

		// Assert
		require.Equal(t, reason, derefOr(previewErr, ""))
		require.Equal(t, "failed", link.Status)
		require.Equal(t, reason, derefOr(link.LastError, ""))
		require.Equal(t, 1, link.AppliedRevision)
		require.Equal(t, []string{platform.ID.String()}, link.GroupIDs)
	})

	t.Run("should apply to every linked project and audit each one as the user who applied", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		tpl := newTemplateV2(t, tn, templateV2Body([]map[string]any{env("Development", "dev", 1)}, nil))
		projectIDs := []string{linkedProjectFromV2(t, tn.Admin, tpl.ID), linkedProjectFromV2(t, tn.Admin, tpl.ID)}
		devEnv := env("Development", "dev", 1)
		devEnv["id"] = tpl.Environments.Items[0].ID
		revision := saveTemplateV2(t, tn, tpl, templateV2Body([]map[string]any{devEnv, env("QA", "qa", 2)}, nil))

		// Action
		projectCount := startApply(t, tn.Admin, tpl.ID, revision)

		// Assert
		require.EqualValues(t, 2, projectCount)
		for _, projectID := range projectIDs {
			link := waitForRun(t, tn, projectID, revision)
			require.Equal(t, "applied", link.Status)
			require.Equal(t, "QA", environmentName(t, tn.Admin, projectID, "qa"))
		}
		events := fixture.WaitForAuditEvents(t, tn, "apply-project-template", 2, func(e fixture.AuditEvent) bool {
			return e.Metadata["templateId"] == tpl.ID.String() && e.Metadata["revision"] == float64(revision)
		})
		require.Len(t, events, 2)
		for _, e := range events {
			require.Equal(t, "user", e.ActorType)
			require.Equal(t, tn.Admin.ID.String(), e.Actor["userId"])
			require.Equal(t, tpl.Name, e.Metadata["templateName"])
		}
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

func TestProjectTemplateV2_ApplyPermission(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	templates := func(actions ...string) fixture.Permission {
		return fixture.Permission{Subject: "project-templates", Action: actions}
	}

	t.Run("should refuse a member who can edit templates but not apply them and change nothing", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		fixture.NewOrgRole(t, tn, "template-editor", templates("read", "edit"))
		editor := tn.NewUser(t, harness.OrgRole("template-editor"))
		tpl := newTemplateV2(t, tn, templateV2Body([]map[string]any{env("Development", "dev", 1)}, nil))
		projectID := linkedProjectFromV2(t, tn.Admin, tpl.ID)
		devEnv := env("Development", "dev", 1)
		devEnv["id"] = tpl.Environments.Items[0].ID
		revision := saveTemplateV2(t, tn, tpl, templateV2Body([]map[string]any{devEnv, env("QA", "qa", 2)}, nil))

		// Action
		preview, err := editor.API.PreviewProjectTemplateV2ApplyWithResponse(t.Context(), tpl.ID, revision)
		require.NoError(t, err)
		applied, err := editor.API.ApplyProjectTemplateV2WithResponse(t.Context(), tpl.ID, revision)
		require.NoError(t, err)

		// Assert
		require.Equal(t, http.StatusForbidden, preview.StatusCode())
		require.Equal(t, http.StatusForbidden, applied.StatusCode())
		link := getTemplateLink(t, tn.Admin, projectID)
		require.Equal(t, "applied", link.Status)
		require.Equal(t, 1, link.AppliedRevision)
		qa, err := tn.Admin.API.GetEnvironmentBySlugWithResponse(t.Context(), projectID, "qa")
		require.NoError(t, err)
		require.Equal(t, http.StatusNotFound, qa.StatusCode())
	})

	t.Run("should refuse listing linked projects to a member who can read templates but not apply them", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		fixture.NewOrgRole(t, tn, "template-reader", templates("read"))
		reader := tn.NewUser(t, harness.OrgRole("template-reader"))
		tpl := newTemplateV2(t, tn, templateV2Body([]map[string]any{env("Development", "dev", 1)}, nil))
		linkedProjectFromV2(t, tn.Admin, tpl.ID)

		// Action
		res, err := reader.API.ListProjectTemplateV2ProjectsWithResponse(t.Context(), tpl.ID, nil)
		require.NoError(t, err)

		// Assert
		require.Equal(t, http.StatusForbidden, res.StatusCode())
		require.NotContains(t, string(res.Body), "projectName")
	})

	t.Run("should let a member with the apply permission apply the template", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		fixture.NewOrgRole(t, tn, "template-applier", templates("read", "apply"))
		applier := tn.NewUser(t, harness.OrgRole("template-applier"))
		tpl := newTemplateV2(t, tn, templateV2Body([]map[string]any{env("Development", "dev", 1)}, nil))
		projectID := linkedProjectFromV2(t, tn.Admin, tpl.ID)
		devEnv := env("Development", "dev", 1)
		devEnv["id"] = tpl.Environments.Items[0].ID
		revision := saveTemplateV2(t, tn, tpl, templateV2Body([]map[string]any{devEnv, env("QA", "qa", 2)}, nil))

		// Action
		projectCount := startApply(t, applier, tpl.ID, revision)
		link := waitForRun(t, tn, projectID, revision)
		linked, err := applier.API.ListProjectTemplateV2ProjectsWithResponse(t.Context(), tpl.ID, nil)
		require.NoError(t, err)

		// Assert
		require.EqualValues(t, 1, projectCount)
		require.Equal(t, "applied", link.Status)
		require.Equal(t, "QA", environmentName(t, tn.Admin, projectID, "qa"))
		require.NotNilf(t, linked.JSON200, "listing linked projects returned %d: %s", linked.StatusCode(), apierr.Body(linked.Body))
		require.Len(t, linked.JSON200.Projects, 1)
		require.Equal(t, projectID, linked.JSON200.Projects[0].ProjectId)
	})
}
