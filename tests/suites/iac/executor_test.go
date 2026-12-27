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
		proj := newIacProject(t, tn)
		proj.mustStartRun(t, tn.Admin, "plan-and-apply")
		plan := proj.claim(t)

		// Action
		res := plan.writeState(t, stateDocument(t, 1))

		// Assert
		require.Equal(t, http.StatusBadRequest, res.StatusCode())
		require.Equal(t, "Only an apply can write the stack's state", apierr.Message(res.Body))
		require.Zero(t, proj.stateVersions(t), "a plan job's state was stored")
	})

	t.Run("should refuse a job's token once the job has finished", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newIacProject(t, tn)
		created, err := tn.Admin.API.CreateIacVariableWithBodyWithResponse(t.Context(), proj.project.ID, "application/json",
			fixturepam.JSONBody(t, map[string]any{"key": "db_password", "category": "terraform", "value": "s3cret", "isSensitive": true}))
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, created.StatusCode(), "creating a variable: %s", apierr.Body(created.Body))
		proj.mustStartRun(t, tn.Admin, "plan-and-apply")
		plan := proj.claim(t)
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
		proj := newIacProject(t, tn)
		runID := proj.planned(t, "plan-and-apply")
		confirmed, err := tn.Admin.API.ConfirmIacRunWithResponse(t.Context(), proj.project.ID, proj.stackID, runID)
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, confirmed.StatusCode(), "confirming: %s", apierr.Body(confirmed.Body))
		apply := proj.claim(t)
		unlocked, err := tn.Admin.API.UnlockIacStateWithBodyWithResponse(t.Context(), proj.project.ID, proj.stackID, "application/json",
			fixturepam.JSONBody(t, map[string]any{"force": true}))
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, unlocked.StatusCode(), "force-unlocking: %s", apierr.Body(unlocked.Body))

		// Action
		res := apply.writeState(t, stateDocument(t, 1))

		// Assert
		require.Equal(t, http.StatusUnauthorized, res.StatusCode())
		require.Zero(t, proj.stateVersions(t), "state was stored for a run that lost the lock")
		require.Equal(t, "errored", proj.runStatus(t, runID))
	})

	t.Run("should tell the gateway that claims a job it may keep the engine's colors in the logs", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newIacProject(t, tn)
		proj.mustStartRun(t, tn.Admin, "plan-and-apply")

		// Action
		res, err := proj.gateway.ClaimIacJobWithResponse(t.Context())

		// Assert
		require.NoError(t, err)
		require.NotNilf(t, res.JSON200, "claiming a job returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
		require.NotNil(t, res.JSON200.Job, "no job was waiting for this gateway")
		require.True(t, res.JSON200.Job.Spec.SupportsColoredLogs)
	})

	t.Run("should refuse the job routes without a job token", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newIacProject(t, tn)
		proj.mustStartRun(t, tn.Admin, "plan-and-apply")
		proj.claim(t)

		// Action
		asUser, err := tn.Admin.API.ListIacJobVariablesWithResponse(t.Context())
		require.NoError(t, err)
		asGateway, err := proj.gateway.ListIacJobVariablesWithResponse(t.Context())

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusUnauthorized, asUser.StatusCode())
		require.Equal(t, http.StatusUnauthorized, asGateway.StatusCode())
	})
}

func TestIacState_Lock(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should hold runs back while a user has the project locked", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newIacProject(t, tn)
		operator := proj.project.NewUser(t, fixture.WithRoles(roleOperator))
		locked, err := operator.API.LockIacStateWithBodyWithResponse(t.Context(), proj.project.ID, proj.stackID, "application/json",
			fixturepam.JSONBody(t, map[string]any{"reason": "migrating state"}))
		require.NoError(t, err)
		require.NotNilf(t, locked.JSON200, "locking returned %d: %s", locked.StatusCode(), apierr.Body(locked.Body))
		runID := proj.mustStartRun(t, tn.Admin, "plan-and-apply")

		// Action
		held, err := proj.gateway.ClaimIacJobWithResponse(t.Context())
		require.NoError(t, err)
		unlocked, err := operator.API.UnlockIacStateWithBodyWithResponse(t.Context(), proj.project.ID, proj.stackID, "application/json",
			fixturepam.JSONBody(t, map[string]any{}))
		require.NoError(t, err)
		released := proj.claim(t)

		// Assert
		require.NotNilf(t, held.JSON200, "claiming returned %d: %s", held.StatusCode(), apierr.Body(held.Body))
		require.Nil(t, held.JSON200.Job, "a job was handed out while the project was locked")
		require.NotNil(t, locked.JSON200.Lock, "locking did not return the lock it took")
		require.NotNilf(t, unlocked.JSON200, "unlocking returned %d: %s", unlocked.StatusCode(), apierr.Body(unlocked.Body))
		require.Nil(t, unlocked.JSON200.Lock, "unlocking returned a lock that is still held")
		require.Equal(t, runID.String(), released.runID)
	})

	t.Run("should refuse an operator releasing a lock another user took", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newIacProject(t, tn)
		holder := proj.project.NewUser(t, fixture.WithRoles(roleOperator))
		other := proj.project.NewUser(t, fixture.WithRoles(roleOperator))
		locked, err := holder.API.LockIacStateWithBodyWithResponse(t.Context(), proj.project.ID, proj.stackID, "application/json",
			fixturepam.JSONBody(t, map[string]any{"reason": "migrating state"}))
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, locked.StatusCode(), "locking: %s", apierr.Body(locked.Body))

		// Action
		plain, err := other.API.UnlockIacStateWithBodyWithResponse(t.Context(), proj.project.ID, proj.stackID, "application/json",
			fixturepam.JSONBody(t, map[string]any{}))
		require.NoError(t, err)
		forced, err := other.API.UnlockIacStateWithBodyWithResponse(t.Context(), proj.project.ID, proj.stackID, "application/json",
			fixturepam.JSONBody(t, map[string]any{"force": true}))

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusConflict, plain.StatusCode())
		require.Equal(t, http.StatusForbidden, forced.StatusCode())
		settings, err := tn.Admin.API.GetIacStackWithResponse(t.Context(), proj.project.ID, proj.stackID)
		require.NoError(t, err)
		require.NotNil(t, settings.JSON200)
		require.NotNil(t, settings.JSON200.Stack.Lock, "the lock was released by someone who did not hold it")
	})
}
