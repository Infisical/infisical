package iac_test

import (
	"bytes"
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fakes/github"
	"github.com/Infisical/infisical/tests/fixture"
	fixturepam "github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

// applying confirms a planned run and claims its apply job.
func (ws *workspace) applying(t *testing.T) (uuid.UUID, job) {
	t.Helper()
	runID := ws.planned(t, "plan-and-apply")
	confirmed, err := ws.tn.Admin.API.ConfirmIacRunWithResponse(t.Context(), ws.project.ID, runID)
	require.NoError(t, err)
	require.Equalf(t, http.StatusOK, confirmed.StatusCode(), "confirming: %s", apierr.Body(confirmed.Body))
	return runID, ws.claim(t)
}

// applied runs a whole plan and apply that leaves the state at serial.
func (ws *workspace) applied(t *testing.T, serial int) {
	t.Helper()
	_, apply := ws.applying(t)
	written := apply.writeState(t, stateDocument(t, serial))
	require.Equalf(t, http.StatusOK, written.StatusCode(), "writing state: %s", apierr.Body(written.Body))
	apply.finish(t, 0)
}

func (ws *workspace) lock(t *testing.T) *api.GetIacWorkspaceResponse {
	t.Helper()
	res, err := ws.tn.Admin.API.GetIacWorkspaceWithResponse(t.Context(), ws.project.ID)
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "reading the workspace returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	return res
}

func TestIacRun_CancelAndDiscard(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should tell the executor to stop when an operator cancels a running plan", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		ws := newWorkspace(t, tn)
		operator := ws.project.NewUser(t, fixture.WithRoles(roleOperator))
		runID := ws.mustStartRun(t, operator, "plan-and-apply")
		plan := ws.claim(t)
		before, err := plan.api.HeartbeatIacJobWithResponse(t.Context())
		require.NoError(t, err)

		// Action
		canceled, err := operator.API.CancelIacRunWithResponse(t.Context(), ws.project.ID, runID)
		require.NoError(t, err)
		after, err := plan.api.HeartbeatIacJobWithResponse(t.Context())
		require.NoError(t, err)
		plan.finish(t, 1)

		// Assert
		require.Equalf(t, http.StatusOK, canceled.StatusCode(), "canceling: %s", apierr.Body(canceled.Body))
		require.NotNil(t, before.JSON200)
		require.False(t, before.JSON200.CancelRequested)
		require.NotNilf(t, after.JSON200, "the heartbeat returned %d: %s", after.StatusCode(), apierr.Body(after.Body))
		require.True(t, after.JSON200.CancelRequested, "the executor was not told the run was canceled")
		require.Equal(t, "canceled", ws.runStatus(t, runID))
		require.Nil(t, ws.lock(t).JSON200.Workspace.Lock, "a canceled run kept the project lock")
	})

	t.Run("should release the project and queue no apply when an operator discards the plan", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		ws := newWorkspace(t, tn)
		operator := ws.project.NewUser(t, fixture.WithRoles(roleOperator))
		runID := ws.planned(t, "plan-and-apply")
		require.NotNil(t, ws.lock(t).JSON200.Workspace.Lock, "a plan awaiting confirmation does not hold the project lock")

		// Action
		discarded, err := operator.API.DiscardIacRunWithResponse(t.Context(), ws.project.ID, runID)
		require.NoError(t, err)
		claimed, err := ws.gateway.ClaimIacJobWithResponse(t.Context())

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, discarded.StatusCode(), "discarding: %s", apierr.Body(discarded.Body))
		require.Equal(t, "discarded", ws.runStatus(t, runID))
		require.Nil(t, ws.lock(t).JSON200.Workspace.Lock, "a discarded run kept the project lock")
		require.NotNil(t, claimed.JSON200)
		require.Nil(t, claimed.JSON200.Job, "an apply was queued for a discarded plan")
	})

	t.Run("should queue a new run of the same commit when an operator retries a discarded run", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		ws := newWorkspace(t, tn)
		operator := ws.project.NewUser(t, fixture.WithRoles(roleOperator))
		runID := ws.planned(t, "plan-and-apply")
		discarded, err := operator.API.DiscardIacRunWithResponse(t.Context(), ws.project.ID, runID)
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, discarded.StatusCode(), "discarding: %s", apierr.Body(discarded.Body))

		// Action
		retried, err := operator.API.RetryIacRunWithResponse(t.Context(), ws.project.ID, runID)

		// Assert
		require.NoError(t, err)
		require.NotNilf(t, retried.JSON200, "retrying returned %d: %s", retried.StatusCode(), apierr.Body(retried.Body))
		require.NotEqual(t, runID.String(), retried.JSON200.Run.Id, "the retry reused the ended run")
		require.Equal(t, discarded.JSON200.Run.CommitSha, retried.JSON200.Run.CommitSha)
		require.NotNil(t, retried.JSON200.Run.VcsProvider, "the retry lost the provider its commit is on")
		require.Equal(t, "github", string(*retried.JSON200.Run.VcsProvider))
		require.NotNil(t, retried.JSON200.Run.Links)
		require.NotNil(t, retried.JSON200.Run.Links.Commit)
		require.Equal(t, "https://github.com/"+ws.repo+"/commit/"+retried.JSON200.Run.CommitSha, *retried.JSON200.Run.Links.Commit)
		require.Equal(t, "plan-and-apply", string(retried.JSON200.Run.Kind))
		require.Equal(t, "pending", string(retried.JSON200.Run.Status))
		require.Equal(t, "discarded", ws.runStatus(t, runID))
		require.Equal(t, 2, ws.runCount(t))
	})

	t.Run("should refuse to retry a run that has not ended", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		ws := newWorkspace(t, tn)
		operator := ws.project.NewUser(t, fixture.WithRoles(roleOperator))
		runID := ws.mustStartRun(t, operator, "plan-and-apply")

		// Action
		retried, err := operator.API.RetryIacRunWithResponse(t.Context(), ws.project.ID, runID)

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusConflict, retried.StatusCode(), "retrying: %s", apierr.Body(retried.Body))
		require.Contains(t, apierr.Body(retried.Body), "The run has not ended yet")
		require.Equal(t, 1, ws.runCount(t))
	})

	t.Run("should refuse to retry a run that finished successfully", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		ws := newWorkspace(t, tn)
		operator := ws.project.NewUser(t, fixture.WithRoles(roleOperator))
		runID := ws.planned(t, "speculative")
		require.Equal(t, "planned-and-finished", ws.runStatus(t, runID))

		// Action
		retried, err := operator.API.RetryIacRunWithResponse(t.Context(), ws.project.ID, runID)

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusConflict, retried.StatusCode(), "retrying: %s", apierr.Body(retried.Body))
		require.Contains(t, apierr.Body(retried.Body), "The run finished successfully")
		require.Equal(t, 1, ws.runCount(t))
	})

	t.Run("should refuse a retry from someone who cannot start runs", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		ws := newWorkspace(t, tn)
		viewer := ws.project.NewUser(t, fixture.WithRoles(roleViewer))
		runID := ws.planned(t, "speculative")

		// Action
		retried, err := viewer.API.RetryIacRunWithResponse(t.Context(), ws.project.ID, runID)

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusForbidden, retried.StatusCode(), "retrying: %s", apierr.Body(retried.Body))
		require.Equal(t, 1, ws.runCount(t))
	})

	t.Run("should show a run's output to the people who can read the run", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		ws := newWorkspace(t, tn)
		viewer := ws.project.NewUser(t, fixture.WithRoles(roleViewer))
		runID := ws.mustStartRun(t, tn.Admin, "plan-and-apply")
		plan := ws.claim(t)

		// Action
		appended, err := plan.api.AppendIacJobLogsWithBodyWithResponse(t.Context(), "application/octet-stream",
			bytes.NewReader([]byte("Plan: 1 to add, 0 to change, 0 to destroy.\n")))
		require.NoError(t, err)
		logs, err := viewer.API.GetIacRunLogsWithResponse(t.Context(), ws.project.ID, runID, nil)

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, appended.StatusCode(), "appending logs: %s", apierr.Body(appended.Body))
		require.NotNilf(t, logs.JSON200, "reading logs returned %d: %s", logs.StatusCode(), apierr.Body(logs.Body))
		require.Contains(t, logs.JSON200.Text, "Plan: 1 to add, 0 to change, 0 to destroy.")
		require.False(t, logs.JSON200.IsComplete, "the log of a running job was reported complete")
	})
}

func TestIacExecutor_Apply(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should give the apply the plan file its plan job uploaded", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		ws := newWorkspace(t, tn)
		runID, apply := ws.applying(t)

		// Action
		plan, err := apply.api.DownloadIacJobPlanWithResponse(t.Context())
		require.NoError(t, err)
		state, err := apply.api.GetIacJobStateWithResponse(t.Context())

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, plan.StatusCode(), "downloading the plan: %s", apierr.Body(plan.Body))
		require.Equal(t, "binary plan of "+runID.String(), string(plan.Body))
		require.Equal(t, http.StatusNotFound, state.StatusCode(), "a project with no state did not answer 404, which the engine reads as empty")
	})

	t.Run("should refuse a state write that does not carry the engine's lock", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		ws := newWorkspace(t, tn)
		_, apply := ws.applying(t)
		locked, err := apply.api.LockIacJobStateWithBodyWithResponse(t.Context(), "application/json",
			fixturepam.JSONBody(t, map[string]any{"ID": "engine-lock-1", "Operation": "OperationTypeApply"}))
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, locked.StatusCode(), "locking state: %s", apierr.Body(locked.Body))
		wrong, right := "engine-lock-2", "engine-lock-1"

		// Action
		refused, err := apply.api.WriteIacJobStateWithBodyWithResponse(t.Context(), &api.WriteIacJobStateParams{ID: &wrong},
			"application/octet-stream", bytes.NewReader(stateDocument(t, 1)))
		require.NoError(t, err)
		versionsAfterRefusal := ws.stateVersions(t)
		accepted, err := apply.api.WriteIacJobStateWithBodyWithResponse(t.Context(), &api.WriteIacJobStateParams{ID: &right},
			"application/octet-stream", bytes.NewReader(stateDocument(t, 1)))
		require.NoError(t, err)
		unlocked, err := apply.api.UnlockIacJobStateWithResponse(t.Context())

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusConflict, refused.StatusCode())
		require.Zero(t, versionsAfterRefusal, "state was stored for a write without the engine lock")
		require.Equalf(t, http.StatusOK, accepted.StatusCode(), "writing state: %s", apierr.Body(accepted.Body))
		require.Equalf(t, http.StatusOK, unlocked.StatusCode(), "unlocking state: %s", apierr.Body(unlocked.Body))
		require.Equal(t, 1, ws.stateVersions(t))
	})
}

func TestIacState(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should refuse a viewer downloading the raw state", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		ws := newWorkspace(t, tn)
		viewer := ws.project.NewUser(t, fixture.WithRoles(roleViewer))
		ws.applied(t, 1)
		versions, err := tn.Admin.API.ListIacStateVersionsWithResponse(t.Context(), ws.project.ID, nil)
		require.NoError(t, err)
		require.NotNil(t, versions.JSON200)
		versionID := uuid.MustParse(versions.JSON200.Versions[0].Id)

		// Action
		summary, err := viewer.API.GetIacStateVersionWithResponse(t.Context(), ws.project.ID, versionID)
		require.NoError(t, err)
		raw, err := viewer.API.DownloadIacStateVersionWithResponse(t.Context(), ws.project.ID, versionID)
		require.NoError(t, err)
		asAdmin, err := tn.Admin.API.DownloadIacStateVersionWithResponse(t.Context(), ws.project.ID, versionID)

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, summary.StatusCode(), "reading a version: %s", apierr.Body(summary.Body))
		require.Equal(t, http.StatusForbidden, raw.StatusCode())
		require.NotContains(t, string(raw.Body), "null_resource")
		require.Equalf(t, http.StatusOK, asAdmin.StatusCode(), "downloading state: %s", apierr.Body(asAdmin.Body))
		require.JSONEq(t, string(stateDocument(t, 1)), string(asAdmin.Body))
	})

	t.Run("should make an earlier version current again when an admin rolls back", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		ws := newWorkspace(t, tn)
		operator := ws.project.NewUser(t, fixture.WithRoles(roleOperator))
		ws.applied(t, 1)
		ws.applied(t, 2)
		versions, err := tn.Admin.API.ListIacStateVersionsWithResponse(t.Context(), ws.project.ID, nil)
		require.NoError(t, err)
		require.NotNil(t, versions.JSON200)
		require.Len(t, versions.JSON200.Versions, 2)
		var first uuid.UUID
		for _, version := range versions.JSON200.Versions {
			if version.Version == 1 {
				first = uuid.MustParse(version.Id)
			}
		}

		// Action
		refused, err := operator.API.RollbackIacStateWithResponse(t.Context(), ws.project.ID, first)
		require.NoError(t, err)
		versionsAfterRefusal := ws.stateVersions(t)
		rolledBack, err := tn.Admin.API.RollbackIacStateWithResponse(t.Context(), ws.project.ID, first)

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusForbidden, refused.StatusCode())
		require.Equal(t, 2, versionsAfterRefusal)
		require.Equalf(t, http.StatusOK, rolledBack.StatusCode(), "rolling back: %s", apierr.Body(rolledBack.Body))
		current, err := tn.Admin.API.GetIacStateWithResponse(t.Context(), ws.project.ID)
		require.NoError(t, err)
		require.NotNil(t, current.JSON200)
		require.NotNil(t, current.JSON200.State)
		require.EqualValues(t, 3, current.JSON200.State.Version.Version)
		raw, err := tn.Admin.API.DownloadIacStateVersionWithResponse(t.Context(), ws.project.ID,
			uuid.MustParse(current.JSON200.State.Version.Id))
		require.NoError(t, err)
		require.JSONEq(t, string(stateDocument(t, 1)), string(raw.Body))
	})
}

func TestIacVariables(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should never return a sensitive value and keep it when only the description changes", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		ws := newWorkspace(t, tn)
		operator := ws.project.NewUser(t, fixture.WithRoles(roleOperator))
		created, err := operator.API.CreateIacVariableWithBodyWithResponse(t.Context(), ws.project.ID, "application/json",
			fixturepam.JSONBody(t, map[string]any{"key": "db_password", "category": "terraform", "value": "s3cret", "isSensitive": true}))
		require.NoError(t, err)
		require.NotNilf(t, created.JSON200, "creating a variable returned %d: %s", created.StatusCode(), apierr.Body(created.Body))
		variableID := uuid.MustParse(created.JSON200.Variable.Id)

		// Action
		updated, err := operator.API.UpdateIacVariableWithBodyWithResponse(t.Context(), ws.project.ID, variableID,
			"application/json", fixturepam.JSONBody(t, map[string]any{"description": "the database password"}))
		require.NoError(t, err)
		listed, err := operator.API.ListIacVariablesWithResponse(t.Context(), ws.project.ID)
		require.NoError(t, err)
		ws.mustStartRun(t, tn.Admin, "plan-and-apply")
		delivered, err := ws.claim(t).api.ListIacJobVariablesWithResponse(t.Context())

		// Assert
		require.NoError(t, err)
		require.NotContains(t, string(created.Body), "s3cret")
		require.Equalf(t, http.StatusOK, updated.StatusCode(), "updating: %s", apierr.Body(updated.Body))
		require.NotNil(t, listed.JSON200)
		require.Len(t, listed.JSON200.Variables, 1)
		require.Nil(t, listed.JSON200.Variables[0].Value)
		require.Equal(t, "the database password", listed.JSON200.Variables[0].Description)
		require.NotContains(t, string(listed.Body), "s3cret")
		require.NotNil(t, delivered.JSON200)
		require.Len(t, delivered.JSON200.Variables, 1)
		require.Equal(t, "s3cret", delivered.JSON200.Variables[0].Value, "the run was not given the value that was saved")
	})

	t.Run("should refuse a viewer deleting a variable", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		ws := newWorkspace(t, tn)
		viewer := ws.project.NewUser(t, fixture.WithRoles(roleViewer))
		created, err := tn.Admin.API.CreateIacVariableWithBodyWithResponse(t.Context(), ws.project.ID, "application/json",
			fixturepam.JSONBody(t, map[string]any{"key": "region", "category": "terraform", "value": "us-east-1"}))
		require.NoError(t, err)
		require.NotNilf(t, created.JSON200, "creating a variable returned %d: %s", created.StatusCode(), apierr.Body(created.Body))
		variableID := uuid.MustParse(created.JSON200.Variable.Id)

		// Action
		refused, err := viewer.API.DeleteIacVariableWithResponse(t.Context(), ws.project.ID, variableID)
		require.NoError(t, err)
		afterRefusal, err := tn.Admin.API.ListIacVariablesWithResponse(t.Context(), ws.project.ID)
		require.NoError(t, err)
		deleted, err := tn.Admin.API.DeleteIacVariableWithResponse(t.Context(), ws.project.ID, variableID)
		require.NoError(t, err)
		afterDelete, err := tn.Admin.API.ListIacVariablesWithResponse(t.Context(), ws.project.ID)

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusForbidden, refused.StatusCode())
		require.NotNil(t, afterRefusal.JSON200)
		require.Len(t, afterRefusal.JSON200.Variables, 1)
		require.Equalf(t, http.StatusOK, deleted.StatusCode(), "deleting: %s", apierr.Body(deleted.Body))
		require.NotNil(t, afterDelete.JSON200)
		require.Empty(t, afterDelete.JSON200.Variables)
	})
}

func TestIacVcsConnection(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should start nothing for later events once disconnected", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		ws := newWorkspace(t, tn)
		body := ws.pushPayload(ws.head)

		// Action
		deleted, err := tn.Admin.API.DeleteIacVcsConnectionWithResponse(t.Context(), ws.project.ID)
		require.NoError(t, err)
		late := ws.deliver(t, "push", "", body)

		// Assert
		require.Equalf(t, http.StatusOK, deleted.StatusCode(), "disconnecting: %s", apierr.Body(deleted.Body))
		require.NotNilf(t, late.JSON200, "the webhook returned %d: %s", late.StatusCode(), apierr.Body(late.Body))
		require.Empty(t, late.JSON200.RunIds, "an event started a run for a disconnected repository")
		require.Zero(t, ws.runCount(t))
		connection, err := tn.Admin.API.GetIacVcsConnectionWithResponse(t.Context(), ws.project.ID)
		require.NoError(t, err)
		require.NotNil(t, connection.JSON200)
		require.Nil(t, connection.JSON200.Connection)
	})

	t.Run("should refuse a queued run its source once the project tracks another repository", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		ws := newWorkspace(t, tn)
		runID := ws.mustStartRun(t, tn.Admin, "plan-and-apply")
		other := "acme/other-" + id.Short()
		ws.gh.Seed(t, github.RepoAt(other, branch, commitSHA(t), map[string]string{"main.tf": "# another repository\n"}))
		moved, err := tn.Admin.API.SaveIacVcsConnectionWithBodyWithResponse(t.Context(), ws.project.ID, "application/json",
			fixturepam.JSONBody(t, map[string]any{"appConnectionId": ws.appConn, "repository": other, "branch": branch}))
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, moved.StatusCode(), "tracking another repository: %s", apierr.Body(moved.Body))
		plan := ws.claim(t)

		// Action
		source, err := plan.api.DownloadIacJobSourceWithResponse(t.Context())

		// Assert
		require.NoError(t, err)
		require.Equal(t, runID.String(), plan.runID)
		require.Equal(t, http.StatusBadRequest, source.StatusCode())
		require.Contains(t, apierr.Body(source.Body), "repository was changed after the run was queued")
		require.Zero(t, ws.gh.Received(t, "GET", "/repos/"+other+"/tarball/"+ws.head),
			"the run's commit was fetched from a repository it was not queued for")
	})

	t.Run("should refuse a trigger path written as a pattern and keep the saved paths", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		ws := newWorkspace(t, tn)
		save := func(paths []string) *api.SaveIacVcsConnectionResponse {
			res, err := tn.Admin.API.SaveIacVcsConnectionWithBodyWithResponse(t.Context(), ws.project.ID, "application/json",
				fixturepam.JSONBody(t, map[string]any{
					"appConnectionId": ws.appConn, "repository": ws.repo, "branch": branch, "triggerPaths": paths,
				}))
			require.NoError(t, err)
			return res
		}
		under := save([]string{"infra/modules/**", "app/[locale]"})

		// Action
		pattern := save([]string{"infra/*.tf"})

		// Assert
		require.NotNilf(t, under.JSON200, "saving a directory returned %d: %s", under.StatusCode(), apierr.Body(under.Body))
		require.Equal(t, []string{"infra/modules", "app/[locale]"}, under.JSON200.Connection.TriggerPaths)
		require.Equal(t, http.StatusBadRequest, pattern.StatusCode())
		require.Contains(t, apierr.Body(pattern.Body), "'infra/*.tf' is a pattern")
		connection, err := tn.Admin.API.GetIacVcsConnectionWithResponse(t.Context(), ws.project.ID)
		require.NoError(t, err)
		require.NotNil(t, connection.JSON200)
		require.Equal(t, []string{"infra/modules", "app/[locale]"}, connection.JSON200.Connection.TriggerPaths)
	})
}
