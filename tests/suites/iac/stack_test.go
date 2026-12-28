package iac_test

import (
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/fixture"
	fixturepam "github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

// on is the same project with its helpers pointed at another of its stacks.
func (proj *iacProject) on(stackID uuid.UUID) *iacProject {
	other := *proj
	other.stackID = stackID
	return &other
}

func (proj *iacProject) stackNames(t *testing.T) []string {
	t.Helper()
	res, err := proj.tn.Admin.API.ListIacStacksWithResponse(t.Context(), proj.project.ID)
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "listing stacks returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	names := make([]string, 0, len(res.JSON200.Stacks))
	for _, stack := range res.JSON200.Stacks {
		names = append(names, stack.Name)
	}
	return names
}

func (proj *iacProject) setVariable(t *testing.T, stackID *uuid.UUID, key, value string) {
	t.Helper()
	body := fixturepam.JSONBody(t, map[string]any{"key": key, "category": "terraform", "value": value})
	if stackID == nil {
		res, err := proj.tn.Admin.API.CreateIacVariableWithBodyWithResponse(t.Context(), proj.project.ID, "application/json", body)
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, res.StatusCode(), "creating a project variable: %s", apierr.Body(res.Body))
		return
	}
	res, err := proj.tn.Admin.API.CreateIacStackVariableWithBodyWithResponse(t.Context(), proj.project.ID, *stackID, "application/json", body)
	require.NoError(t, err)
	require.Equalf(t, http.StatusOK, res.StatusCode(), "creating a stack variable: %s", apierr.Body(res.Body))
}

func (j job) variables(t *testing.T) map[string]string {
	t.Helper()
	res, err := j.api.ListIacJobVariablesWithResponse(t.Context())
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "reading the job's variables returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	values := map[string]string{}
	for _, variable := range res.JSON200.Variables {
		values[variable.Key] = variable.Value
	}
	return values
}

func TestIacStack(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should keep each stack's runs and state out of the project's other stacks", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newIacProject(t, tn)
		prod := proj.on(proj.newStack(t, map[string]any{"name": "prod"}))
		runID := proj.mustStartRun(t, tn.Admin, "speculative")

		// Action
		imported := prod.importState(t, tn.Admin, stateDocument(t, 4))
		crossed, err := tn.Admin.API.GetIacRunWithResponse(t.Context(), proj.project.ID, prod.stackID, runID)

		// Assert
		require.NoError(t, err)
		require.NotNilf(t, imported.JSON200, "importing returned %d: %s", imported.StatusCode(), apierr.Body(imported.Body))
		require.Equal(t, http.StatusNotFound, crossed.StatusCode(), "a run was readable through another stack's path")
		require.Equal(t, 1, proj.runCount(t))
		require.Zero(t, prod.runCount(t), "a run appeared on a stack it was not started on")
		require.Equal(t, 1, prod.stateVersions(t))
		require.Zero(t, proj.stateVersions(t), "state imported into one stack appeared on another")
	})

	t.Run("should give a run the project's variables with its own stack's values in place of the ones they override", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newIacProject(t, tn)
		prod := proj.on(proj.newStack(t, map[string]any{"name": "prod"}))
		proj.setVariable(t, nil, "region", "us-east-1")
		proj.setVariable(t, nil, "team", "platform")
		proj.setVariable(t, &prod.stackID, "region", "eu-west-1")
		proj.setVariable(t, &prod.stackID, "replicas", "3")

		// Action
		proj.mustStartRun(t, tn.Admin, "speculative")
		inherited := proj.claim(t).variables(t)
		prod.mustStartRun(t, tn.Admin, "speculative")
		overridden := prod.claim(t).variables(t)

		// Assert
		require.Equal(t, map[string]string{"region": "us-east-1", "team": "platform"}, inherited)
		require.Equal(t, map[string]string{"region": "eu-west-1", "team": "platform", "replicas": "3"}, overridden)
	})

	t.Run("should pass a stack variable's edited value to its runs and the project's value once it is deleted", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newIacProject(t, tn)
		prod := proj.on(proj.newStack(t, map[string]any{"name": "prod"}))
		proj.setVariable(t, nil, "region", "us-east-1")
		proj.setVariable(t, &prod.stackID, "region", "eu-west-1")
		listed, err := tn.Admin.API.ListIacStackVariablesWithResponse(t.Context(), proj.project.ID, prod.stackID)
		require.NoError(t, err)
		require.NotNilf(t, listed.JSON200, "listing stack variables returned %d: %s", listed.StatusCode(), apierr.Body(listed.Body))
		require.Len(t, listed.JSON200.Variables, 1, "a stack lists only its own variables")
		variableID := uuid.MustParse(listed.JSON200.Variables[0].Id)

		// Action
		updated, err := tn.Admin.API.UpdateIacStackVariableWithBodyWithResponse(t.Context(), proj.project.ID, prod.stackID, variableID,
			"application/json", fixturepam.JSONBody(t, map[string]any{"value": "ap-south-1"}))
		require.NoError(t, err)
		prod.mustStartRun(t, tn.Admin, "speculative")
		edited := prod.claim(t).variables(t)
		crossed, err := tn.Admin.API.DeleteIacStackVariableWithResponse(t.Context(), proj.project.ID, proj.stackID, variableID)
		require.NoError(t, err)
		deleted, err := tn.Admin.API.DeleteIacStackVariableWithResponse(t.Context(), proj.project.ID, prod.stackID, variableID)
		require.NoError(t, err)
		prod.mustStartRun(t, tn.Admin, "speculative")
		inherited := prod.claim(t).variables(t)

		// Assert
		require.Equalf(t, http.StatusOK, updated.StatusCode(), "updating a stack variable: %s", apierr.Body(updated.Body))
		require.Equal(t, map[string]string{"region": "ap-south-1"}, edited)
		require.Equal(t, http.StatusNotFound, crossed.StatusCode(), "a variable was deleted through another stack's path")
		require.Equalf(t, http.StatusOK, deleted.StatusCode(), "deleting a stack variable: %s", apierr.Body(deleted.Body))
		require.Equal(t, map[string]string{"region": "us-east-1"}, inherited)
	})

	t.Run("should lock one stack and leave the project's other stacks free to run", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newIacProject(t, tn)
		prod := proj.on(proj.newStack(t, map[string]any{"name": "prod"}))

		// Action
		locked, err := tn.Admin.API.LockIacStateWithBodyWithResponse(t.Context(), proj.project.ID, prod.stackID, "application/json",
			fixturepam.JSONBody(t, map[string]any{"reason": "Freeze"}))
		require.NoError(t, err)
		runID := proj.planned(t, "plan-and-apply")

		// Assert
		require.Equalf(t, http.StatusOK, locked.StatusCode(), "locking the stack: %s", apierr.Body(locked.Body))
		require.NotNil(t, prod.lock(t).JSON200.Stack.Lock)
		require.Equal(t, "needs-confirmation", proj.runStatus(t, runID))
	})

	t.Run("should refuse a second stack with a name the project already uses", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newIacProject(t, tn)

		// Action
		res, err := tn.Admin.API.CreateIacStackWithBodyWithResponse(t.Context(), proj.project.ID, "application/json",
			fixturepam.JSONBody(t, map[string]any{"name": "default"}))

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusConflict, res.StatusCode())
		require.Equal(t, "This project already has a stack named 'default'", apierr.Message(res.Body))
		require.Equal(t, []string{"default"}, proj.stackNames(t))
	})

	t.Run("should refuse a viewer creating or deleting a stack", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newIacProject(t, tn)
		viewer := proj.project.NewUser(t, fixture.WithRoles(roleViewer))

		// Action
		created, err := viewer.API.CreateIacStackWithBodyWithResponse(t.Context(), proj.project.ID, "application/json",
			fixturepam.JSONBody(t, map[string]any{"name": "prod"}))
		require.NoError(t, err)
		deleted, err := viewer.API.DeleteIacStackWithResponse(t.Context(), proj.project.ID, proj.stackID)

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusForbidden, created.StatusCode())
		require.Equal(t, http.StatusForbidden, deleted.StatusCode())
		require.Equal(t, []string{"default"}, proj.stackNames(t))
	})

	t.Run("should list stacks without their latest run for a member who may not read runs", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newIacProject(t, tn)
		proj.project.NewRole(t, "settings-reader", fixture.Permission{Subject: "iac-settings", Action: []string{"read"}})
		reader := proj.project.NewUser(t, fixture.WithRoles("settings-reader"))
		runID := proj.mustStartRun(t, tn.Admin, "speculative")

		// Action
		asReader, err := reader.API.ListIacStacksWithResponse(t.Context(), proj.project.ID)
		require.NoError(t, err)
		asAdmin, err := tn.Admin.API.ListIacStacksWithResponse(t.Context(), proj.project.ID)

		// Assert
		require.NoError(t, err)
		require.NotNilf(t, asAdmin.JSON200, "listing stacks returned %d: %s", asAdmin.StatusCode(), apierr.Body(asAdmin.Body))
		require.NotNil(t, asAdmin.JSON200.Stacks[0].LatestRun)
		require.Equal(t, runID.String(), asAdmin.JSON200.Stacks[0].LatestRun.Id)
		require.NotNilf(t, asReader.JSON200, "listing stacks returned %d: %s", asReader.StatusCode(), apierr.Body(asReader.Body))
		require.Len(t, asReader.JSON200.Stacks, 1)
		require.Nil(t, asReader.JSON200.Stacks[0].LatestRun, "a run was shown to a member who may not read runs")
	})

	t.Run("should show stacks to a member who may read runs only and to no one without an IaC permission", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newIacProject(t, tn)
		proj.project.NewRole(t, "run-reader", fixture.Permission{Subject: "iac-runs", Action: []string{"read"}})
		proj.project.NewRole(t, "member-reader", fixture.Permission{Subject: "member", Action: []string{"read"}})
		runReader := proj.project.NewUser(t, fixture.WithRoles("run-reader"))
		outsider := proj.project.NewUser(t, fixture.WithRoles("member-reader"))

		// Action
		listed, err := runReader.API.ListIacStacksWithResponse(t.Context(), proj.project.ID)
		require.NoError(t, err)
		opened, err := runReader.API.GetIacStackWithResponse(t.Context(), proj.project.ID, proj.stackID)
		require.NoError(t, err)
		refusedList, err := outsider.API.ListIacStacksWithResponse(t.Context(), proj.project.ID)
		require.NoError(t, err)
		refusedOpen, err := outsider.API.GetIacStackWithResponse(t.Context(), proj.project.ID, proj.stackID)

		// Assert
		require.NoError(t, err)
		require.NotNilf(t, listed.JSON200, "listing stacks returned %d: %s", listed.StatusCode(), apierr.Body(listed.Body))
		require.Len(t, listed.JSON200.Stacks, 1)
		require.NotNilf(t, opened.JSON200, "reading the stack returned %d: %s", opened.StatusCode(), apierr.Body(opened.Body))
		require.Equalf(t, http.StatusForbidden, refusedList.StatusCode(), "listing: %s", apierr.Body(refusedList.Body))
		require.Equalf(t, http.StatusForbidden, refusedOpen.StatusCode(), "reading: %s", apierr.Body(refusedOpen.Body))
	})

	t.Run("should show a stack's custom image and command only to a member who may read settings", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newIacProject(t, tn)
		proj.project.NewRole(t, "variable-reader", fixture.Permission{Subject: "iac-variables", Action: []string{"read"}})
		proj.project.NewRole(t, "settings-reader", fixture.Permission{Subject: "iac-settings", Action: []string{"read"}})
		variableReader := proj.project.NewUser(t, fixture.WithRoles("variable-reader"))
		settingsReader := proj.project.NewUser(t, fixture.WithRoles("settings-reader"))
		updated, err := tn.Admin.API.UpdateIacStackWithBodyWithResponse(t.Context(), proj.project.ID, proj.stackID, "application/json",
			fixturepam.JSONBody(t, map[string]any{
				"engine":        "custom",
				"customImage":   "registry.example.com/team/image:tag",
				"customCommand": "make apply",
			}))
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, updated.StatusCode(), "choosing the custom engine: %s", apierr.Body(updated.Body))

		// Action
		hiddenList, err := variableReader.API.ListIacStacksWithResponse(t.Context(), proj.project.ID)
		require.NoError(t, err)
		hidden, err := variableReader.API.GetIacStackWithResponse(t.Context(), proj.project.ID, proj.stackID)
		require.NoError(t, err)
		shown, err := settingsReader.API.GetIacStackWithResponse(t.Context(), proj.project.ID, proj.stackID)

		// Assert
		require.NoError(t, err)
		require.NotNilf(t, hiddenList.JSON200, "listing stacks returned %d: %s", hiddenList.StatusCode(), apierr.Body(hiddenList.Body))
		require.Len(t, hiddenList.JSON200.Stacks, 1)
		require.Nil(t, hiddenList.JSON200.Stacks[0].CustomImage)
		require.Nil(t, hiddenList.JSON200.Stacks[0].CustomCommand)
		require.NotNilf(t, hidden.JSON200, "reading the stack returned %d: %s", hidden.StatusCode(), apierr.Body(hidden.Body))
		require.Nil(t, hidden.JSON200.Stack.CustomImage)
		require.Nil(t, hidden.JSON200.Stack.CustomCommand)
		require.NotNilf(t, shown.JSON200, "reading the stack returned %d: %s", shown.StatusCode(), apierr.Body(shown.Body))
		require.Equal(t, "registry.example.com/team/image:tag", *shown.JSON200.Stack.CustomImage)
		require.Equal(t, "make apply", *shown.JSON200.Stack.CustomCommand)
	})

	t.Run("should refuse deleting a stack that holds state to a member who may edit settings but not import state", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newIacProject(t, tn)
		proj.project.NewRole(t, "settings-editor", fixture.Permission{Subject: "iac-settings", Action: []string{"read", "edit"}})
		editor := proj.project.NewUser(t, fixture.WithRoles("settings-editor"))
		empty := proj.newStack(t, map[string]any{"name": "empty"})
		imported := proj.importState(t, tn.Admin, stateDocument(t, 1))
		require.NotNilf(t, imported.JSON200, "importing state returned %d: %s", imported.StatusCode(), apierr.Body(imported.Body))

		// Action
		refused, err := editor.API.DeleteIacStackWithResponse(t.Context(), proj.project.ID, proj.stackID)
		require.NoError(t, err)
		deleted, err := editor.API.DeleteIacStackWithResponse(t.Context(), proj.project.ID, empty)

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusForbidden, refused.StatusCode(), "deleting: %s", apierr.Body(refused.Body))
		require.Equalf(t, http.StatusOK, deleted.StatusCode(), "deleting the empty stack: %s", apierr.Body(deleted.Body))
		require.Equal(t, 1, proj.stateVersions(t))
		require.NotContains(t, proj.stackNames(t), "empty")
	})

	t.Run("should refuse deleting a stack that holds runs to a member who may edit settings but not apply runs", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newIacProject(t, tn)
		proj.project.NewRole(t, "settings-editor", fixture.Permission{Subject: "iac-settings", Action: []string{"read", "edit"}})
		proj.project.NewRole(t, "run-applier", fixture.Permission{Subject: "iac-runs", Action: []string{"apply"}})
		editor := proj.project.NewUser(t, fixture.WithRoles("settings-editor"))
		applier := proj.project.NewUser(t, fixture.WithRoles("settings-editor", "run-applier"))
		prod := proj.on(proj.newStack(t, map[string]any{"name": "prod"}))
		runID := prod.mustStartRun(t, tn.Admin, "speculative")
		canceled, err := tn.Admin.API.CancelIacRunWithResponse(t.Context(), proj.project.ID, prod.stackID, runID)
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, canceled.StatusCode(), "canceling the run: %s", apierr.Body(canceled.Body))

		// Action
		refused, err := editor.API.DeleteIacStackWithResponse(t.Context(), proj.project.ID, prod.stackID)
		require.NoError(t, err)
		runsAfterRefusal := prod.runCount(t)
		deleted, err := applier.API.DeleteIacStackWithResponse(t.Context(), proj.project.ID, prod.stackID)

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusForbidden, refused.StatusCode(), "deleting: %s", apierr.Body(refused.Body))
		require.Equal(t, 1, runsAfterRefusal)
		require.Equalf(t, http.StatusOK, deleted.StatusCode(), "deleting with the apply permission: %s", apierr.Body(deleted.Body))
		require.Equal(t, []string{"default"}, proj.stackNames(t))
	})

	t.Run("should refuse a stack addressed through a project it does not belong to", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newIacProject(t, tn)
		other := fixture.NewProject(t, tn, fixture.WithProjectType("infra-management"))

		// Action
		read, err := tn.Admin.API.GetIacStackWithResponse(t.Context(), other.ID, proj.stackID)
		require.NoError(t, err)
		deleted, err := tn.Admin.API.DeleteIacStackWithResponse(t.Context(), other.ID, proj.stackID)

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusNotFound, read.StatusCode())
		require.Equal(t, http.StatusNotFound, deleted.StatusCode())
		require.Equal(t, []string{"default"}, proj.stackNames(t))
	})

	t.Run("should refuse deleting a stack with an unfinished run and delete it once the run has ended", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newIacProject(t, tn)
		prod := proj.on(proj.newStack(t, map[string]any{"name": "prod"}))
		runID := prod.mustStartRun(t, tn.Admin, "speculative")

		// Action
		busy, err := tn.Admin.API.DeleteIacStackWithResponse(t.Context(), proj.project.ID, prod.stackID)
		require.NoError(t, err)
		namesWhileBusy := proj.stackNames(t)
		canceled, err := tn.Admin.API.CancelIacRunWithResponse(t.Context(), proj.project.ID, prod.stackID, runID)
		require.NoError(t, err)
		deleted, err := tn.Admin.API.DeleteIacStackWithResponse(t.Context(), proj.project.ID, prod.stackID)

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusConflict, busy.StatusCode())
		require.ElementsMatch(t, []string{"default", "prod"}, namesWhileBusy)
		require.Equalf(t, http.StatusOK, canceled.StatusCode(), "canceling the run: %s", apierr.Body(canceled.Body))
		require.Equalf(t, http.StatusOK, deleted.StatusCode(), "deleting the stack: %s", apierr.Body(deleted.Body))
		require.Equal(t, []string{"default"}, proj.stackNames(t))
		fixture.RequireAuditedBy(t, tn, tn.Admin, "iac-stack-delete", "stackId", prod.stackID.String())
	})

	t.Run("should run a push only on the stacks that track its branch and watch a path it changed", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newIacProject(t, tn)
		watching := proj.on(proj.newStack(t, map[string]any{"name": "watching", "triggerPaths": []string{"main.tf"}}))
		elsewhere := proj.on(proj.newStack(t, map[string]any{"name": "elsewhere", "triggerPaths": []string{"envs/prod"}}))
		release := proj.on(proj.newStack(t, map[string]any{"name": "release", "branch": "release"}))

		// Action
		res := proj.deliver(t, "push", "", proj.pushPayload(proj.head))

		// Assert
		require.NotNilf(t, res.JSON200, "the webhook returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
		require.Len(t, res.JSON200.RunIds, 2)
		require.Equal(t, 1, proj.runCount(t))
		require.Equal(t, 1, watching.runCount(t))
		require.Zero(t, elsewhere.runCount(t), "a stack that watches no changed path ran")
		require.Zero(t, release.runCount(t), "a stack that tracks another branch ran")
	})

	t.Run("should run a push outside a stack's working directory only on a stack told to run on any change", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newIacProject(t, tn)
		inDirectory := proj.on(proj.newStack(t, map[string]any{"name": "in-directory", "workingDirectory": "envs/prod"}))
		anyChange := proj.on(proj.newStack(t, map[string]any{
			"name": "any-change", "workingDirectory": "envs/prod", "triggerPaths": []string{},
		}))
		withModule := proj.on(proj.newStack(t, map[string]any{
			"name": "with-module", "workingDirectory": "envs/prod", "triggerPaths": []string{"main.tf"},
		}))

		// Action
		res := proj.deliver(t, "push", "", proj.pushPayload(proj.head))

		// Assert
		require.NotNilf(t, res.JSON200, "the webhook returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
		require.Zero(t, inDirectory.runCount(t), "a stack ran for a change outside its working directory")
		require.Equal(t, 1, anyChange.runCount(t))
		require.Equal(t, 1, withModule.runCount(t))
		watched := func(stack *iacProject) []string {
			got, err := tn.Admin.API.GetIacStackWithResponse(t.Context(), proj.project.ID, stack.stackID)
			require.NoError(t, err)
			require.NotNilf(t, got.JSON200, "reading the stack returned %d: %s", got.StatusCode(), apierr.Body(got.Body))
			return got.JSON200.Stack.TriggerPaths
		}
		require.Equal(t, []string{"envs/prod"}, watched(inDirectory))
		require.Empty(t, watched(anyChange))
		require.Equal(t, []string{"envs/prod", "main.tf"}, watched(withModule))
	})
}
