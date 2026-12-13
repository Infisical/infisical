package iac_test

import (
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/fixture"
	fixturepam "github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/stretchr/testify/require"
)

func TestIacExecutor_JobToken(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should refuse a plan job writing the project's state", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		ws := newWorkspace(t, tn)
		ws.mustStartRun(t, tn.Admin, "plan-and-apply")
		plan := ws.claim(t)

		// Action
		res := plan.writeState(t, stateDocument(t, 1))

		// Assert
		require.Equal(t, http.StatusBadRequest, res.StatusCode())
		require.Equal(t, "Only an apply can write the project's state", apierr.Message(res.Body))
		require.Zero(t, ws.stateVersions(t), "a plan job's state was stored")
	})

	t.Run("should refuse a job's token once the job has finished", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		ws := newWorkspace(t, tn)
		created, err := tn.Admin.API.CreateIacVariableWithBodyWithResponse(t.Context(), ws.project.ID, "application/json",
			fixturepam.JSONBody(t, map[string]any{"key": "db_password", "category": "terraform", "value": "s3cret", "isSensitive": true}))
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, created.StatusCode(), "creating a variable: %s", apierr.Body(created.Body))
		ws.mustStartRun(t, tn.Admin, "plan-and-apply")
		plan := ws.claim(t)
		before, err := plan.api.ListIacJobVariablesWithResponse(t.Context())
		require.NoError(t, err)
		plan.uploadPlan(t)
		plan.finish(t, 0)

		// Action
		after, err := plan.api.ListIacJobVariablesWithResponse(t.Context())

		// Assert
		require.NoError(t, err)
		require.NotNilf(t, before.JSON200, "a running job could not read its variables: %s", apierr.Body(before.Body))
		require.Len(t, before.JSON200.Variables, 1)
		require.Equal(t, "s3cret", before.JSON200.Variables[0].Value)
		require.Equal(t, http.StatusUnauthorized, after.StatusCode())
		require.NotContains(t, string(after.Body), "s3cret")
	})

	t.Run("should refuse an apply whose run an admin force-unlocked", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		ws := newWorkspace(t, tn)
		runID := ws.planned(t, "plan-and-apply")
		confirmed, err := tn.Admin.API.ConfirmIacRunWithResponse(t.Context(), ws.project.ID, runID)
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, confirmed.StatusCode(), "confirming: %s", apierr.Body(confirmed.Body))
		apply := ws.claim(t)
		unlocked, err := tn.Admin.API.UnlockIacWorkspaceWithBodyWithResponse(t.Context(), ws.project.ID, "application/json",
			fixturepam.JSONBody(t, map[string]any{"force": true}))
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, unlocked.StatusCode(), "force-unlocking: %s", apierr.Body(unlocked.Body))

		// Action
		res := apply.writeState(t, stateDocument(t, 1))

		// Assert
		require.Equal(t, http.StatusUnauthorized, res.StatusCode())
		require.Zero(t, ws.stateVersions(t), "state was stored for a run that lost the lock")
		require.Equal(t, "errored", ws.runStatus(t, runID))
	})

	t.Run("should refuse the job routes without a job token", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		ws := newWorkspace(t, tn)
		ws.mustStartRun(t, tn.Admin, "plan-and-apply")
		ws.claim(t)

		// Action
		asUser, err := tn.Admin.API.ListIacJobVariablesWithResponse(t.Context())
		require.NoError(t, err)
		asGateway, err := ws.gateway.ListIacJobVariablesWithResponse(t.Context())

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusUnauthorized, asUser.StatusCode())
		require.Equal(t, http.StatusUnauthorized, asGateway.StatusCode())
	})
}

func TestIacWorkspace_Lock(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should hold runs back while a user has the project locked", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		ws := newWorkspace(t, tn)
		operator := ws.project.NewUser(t, fixture.WithRoles(roleOperator))
		locked, err := operator.API.LockIacWorkspaceWithBodyWithResponse(t.Context(), ws.project.ID, "application/json",
			fixturepam.JSONBody(t, map[string]any{"reason": "migrating state"}))
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, locked.StatusCode(), "locking: %s", apierr.Body(locked.Body))
		runID := ws.mustStartRun(t, tn.Admin, "plan-and-apply")

		// Action
		held, err := ws.gateway.ClaimIacJobWithResponse(t.Context())
		require.NoError(t, err)
		unlocked, err := operator.API.UnlockIacWorkspaceWithBodyWithResponse(t.Context(), ws.project.ID, "application/json",
			fixturepam.JSONBody(t, map[string]any{}))
		require.NoError(t, err)
		released := ws.claim(t)

		// Assert
		require.NotNilf(t, held.JSON200, "claiming returned %d: %s", held.StatusCode(), apierr.Body(held.Body))
		require.Nil(t, held.JSON200.Job, "a job was handed out while the project was locked")
		require.Equalf(t, http.StatusOK, unlocked.StatusCode(), "unlocking: %s", apierr.Body(unlocked.Body))
		require.Equal(t, runID.String(), released.runID)
	})

	t.Run("should refuse an operator releasing a lock another user took", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		ws := newWorkspace(t, tn)
		holder := ws.project.NewUser(t, fixture.WithRoles(roleOperator))
		other := ws.project.NewUser(t, fixture.WithRoles(roleOperator))
		locked, err := holder.API.LockIacWorkspaceWithBodyWithResponse(t.Context(), ws.project.ID, "application/json",
			fixturepam.JSONBody(t, map[string]any{"reason": "migrating state"}))
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, locked.StatusCode(), "locking: %s", apierr.Body(locked.Body))

		// Action
		plain, err := other.API.UnlockIacWorkspaceWithBodyWithResponse(t.Context(), ws.project.ID, "application/json",
			fixturepam.JSONBody(t, map[string]any{}))
		require.NoError(t, err)
		forced, err := other.API.UnlockIacWorkspaceWithBodyWithResponse(t.Context(), ws.project.ID, "application/json",
			fixturepam.JSONBody(t, map[string]any{"force": true}))

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusConflict, plain.StatusCode())
		require.Equal(t, http.StatusForbidden, forced.StatusCode())
		workspace, err := tn.Admin.API.GetIacWorkspaceWithResponse(t.Context(), ws.project.ID)
		require.NoError(t, err)
		require.NotNil(t, workspace.JSON200)
		require.NotNil(t, workspace.JSON200.Workspace.Lock, "the lock was released by someone who did not hold it")
	})
}
