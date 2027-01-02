package iac_test

import (
	"encoding/json"
	"github.com/Infisical/infisical/tests/clients/api"
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/fixture"
	fixturepam "github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/stretchr/testify/require"
)

func TestIacRun_PlanAndApply(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should store the state an apply writes once an operator confirms the plan", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newIacProject(t, tn)
		operator := proj.project.NewUser(t, fixture.WithRoles(roleOperator))
		runID := proj.mustStartRun(t, operator, "plan-and-apply")
		plan := proj.claim(t)
		plan.uploadPlan(t)
		plan.finish(t, 0)
		require.Equal(t, "needs-confirmation", proj.runStatus(t, runID))

		// Action
		confirmed, err := operator.API.ConfirmIacRunWithResponse(t.Context(), proj.project.ID, proj.stackID, runID)
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, confirmed.StatusCode(), "confirming: %s", apierr.Body(confirmed.Body))
		apply := proj.claim(t)
		written := apply.writeState(t, stateDocument(t, 1))
		apply.finish(t, 0)

		// Assert
		require.Equal(t, "apply", apply.kind)
		require.Equal(t, runID.String(), apply.runID)
		require.Equalf(t, http.StatusOK, written.StatusCode(), "writing state: %s", apierr.Body(written.Body))
		require.Equal(t, "applied", proj.runStatus(t, runID))

		state, err := operator.API.GetIacStateWithResponse(t.Context(), proj.project.ID, proj.stackID)
		require.NoError(t, err)
		require.NotNil(t, state.JSON200)
		require.NotNil(t, state.JSON200.State, "the project has no state after the apply")
		require.EqualValues(t, 1, state.JSON200.State.Version.Version)
		require.Equal(t, runID.String(), *state.JSON200.State.Version.RunId)
		require.Len(t, state.JSON200.State.Resources, 1)
		require.Equal(t, "null_resource.example", state.JSON200.State.Resources[0].Address)

		settings, err := operator.API.GetIacStackWithResponse(t.Context(), proj.project.ID, proj.stackID)
		require.NoError(t, err)
		require.NotNil(t, settings.JSON200)
		require.Nil(t, settings.JSON200.Stack.Lock, "the run kept the stack lock after it finished")
	})

	t.Run("should start a confirmed apply before plans other stacks queued ahead of it", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newIacProject(t, tn)
		runID := proj.planned(t, "plan-and-apply")
		stackID := proj.stackID
		proj.stackID = proj.newStack(t, map[string]any{"name": "other"})
		proj.mustStartRun(t, tn.Admin, "plan-and-apply")

		// Action
		confirmed, err := tn.Admin.API.ConfirmIacRunWithResponse(t.Context(), proj.project.ID, stackID, runID)
		require.NoError(t, err)
		next := proj.claim(t)
		started, err := tn.Admin.API.GetIacRunWithResponse(t.Context(), proj.project.ID, stackID, runID)
		require.NoError(t, err)

		// Assert
		require.NotNilf(t, confirmed.JSON200, "confirming returned %d: %s", confirmed.StatusCode(), apierr.Body(confirmed.Body))
		require.True(t, confirmed.JSON200.Run.IsWaitingToApply, "a confirmed apply no gateway started is not shown as waiting")
		require.Equal(t, runID.String(), next.runID)
		require.Equal(t, "apply", next.kind)
		require.NotNil(t, started.JSON200)
		require.False(t, started.JSON200.Run.IsWaitingToApply, "a running apply is still shown as waiting")
	})

	t.Run("should keep sensitive plan values, variables and prior state out of the plan a viewer reads", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newIacProject(t, tn)
		viewer := proj.project.NewUser(t, fixture.WithRoles(roleViewer))
		runID := proj.planned(t, "plan-and-apply")

		// Action
		res, err := viewer.API.GetIacRunPlanWithResponse(t.Context(), proj.project.ID, proj.stackID, runID)

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, res.StatusCode(), "reading the plan: %s", apierr.Body(res.Body))
		body := string(res.Body)
		require.Contains(t, body, "null_resource.example")
		require.Contains(t, body, `"name":"example"`)
		require.Contains(t, body, "(sensitive value)")
		require.NotContains(t, body, "hunter2")
	})

	t.Run("should tell a viewer why the engine replaces or destroys a resource", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newIacProject(t, tn)
		viewer := proj.project.NewUser(t, fixture.WithRoles(roleViewer))
		runID := proj.mustStartRun(t, tn.Admin, "plan-and-apply")
		plan := proj.claim(t)
		withReasons, err := json.Marshal(map[string]any{
			"format_version": "1.2",
			"resource_changes": []any{
				map[string]any{
					"address":       "null_resource.replaced",
					"type":          "null_resource",
					"action_reason": "replace_because_cannot_update",
					"change": map[string]any{
						"actions":       []string{"delete", "create"},
						"before":        map[string]any{"name": "old"},
						"after":         map[string]any{"name": "new"},
						"replace_paths": []any{[]any{"name"}},
					},
				},
				map[string]any{
					"address":       "null_resource.removed",
					"type":          "null_resource",
					"action_reason": "delete_because_no_resource_config",
					"change":        map[string]any{"actions": []string{"delete"}, "before": map[string]any{"name": "gone"}},
				},
				map[string]any{
					"address":       "null_resource.invented",
					"type":          "null_resource",
					"action_reason": "<b>not a reason</b>",
					"change":        map[string]any{"actions": []string{"create"}, "after": map[string]any{"name": "made"}},
				},
			},
		})
		require.NoError(t, err)
		plan.uploadPlanJSON(t, withReasons)
		plan.finish(t, 0)

		// Action
		res, err := viewer.API.GetIacRunPlanWithResponse(t.Context(), proj.project.ID, proj.stackID, runID)

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, res.StatusCode(), "reading the plan: %s", apierr.Body(res.Body))
		body := string(res.Body)
		require.Contains(t, body, `"action_reason":"replace_because_cannot_update"`)
		require.Contains(t, body, `"replace_paths":[["name"]]`)
		require.Contains(t, body, `"action_reason":"delete_because_no_resource_config"`)
		require.NotContains(t, body, "not a reason")
	})

	t.Run("should end a speculative plan without asking for confirmation or taking the project lock", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newIacProject(t, tn)
		runID := proj.mustStartRun(t, tn.Admin, "speculative")
		plan := proj.claim(t)

		// Action
		settings, err := tn.Admin.API.GetIacStackWithResponse(t.Context(), proj.project.ID, proj.stackID)
		require.NoError(t, err)
		plan.uploadPlan(t)
		plan.finish(t, 0)
		confirmed, err := tn.Admin.API.ConfirmIacRunWithResponse(t.Context(), proj.project.ID, proj.stackID, runID)

		// Assert
		require.NoError(t, err)
		require.NotNil(t, settings.JSON200)
		require.Nil(t, settings.JSON200.Stack.Lock, "a speculative plan locked the stack")
		require.NotEqual(t, http.StatusOK, confirmed.StatusCode(), "a speculative plan was confirmed for apply")
		require.Equal(t, "planned-and-finished", proj.runStatus(t, runID))
	})

	t.Run("should mark the run errored and release the lock when the plan fails", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newIacProject(t, tn)
		runID := proj.mustStartRun(t, tn.Admin, "plan-and-apply")
		plan := proj.claim(t)

		// Action
		plan.finish(t, 1)

		// Assert
		require.Equal(t, "errored", proj.runStatus(t, runID))
		settings, err := tn.Admin.API.GetIacStackWithResponse(t.Context(), proj.project.ID, proj.stackID)
		require.NoError(t, err)
		require.NotNil(t, settings.JSON200)
		require.Nil(t, settings.JSON200.Stack.Lock, "a failed run kept the stack lock")
	})
}

func TestIacRun_Permissions(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should refuse a viewer starting a run", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newIacProject(t, tn)
		viewer := proj.project.NewUser(t, fixture.WithRoles(roleViewer))

		// Action
		status, _, _ := proj.startRun(t, viewer, "plan-and-apply")

		// Assert
		require.Equal(t, http.StatusForbidden, status)
		require.Zero(t, proj.runCount(t), "a run was queued for a viewer")
	})

	t.Run("should refuse a planner confirming an apply", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newIacProject(t, tn)
		planner := proj.project.NewUser(t, fixture.WithRoles("iac-planner"))
		runID := proj.mustStartRun(t, planner, "plan-and-apply")
		plan := proj.claim(t)
		plan.uploadPlan(t)
		plan.finish(t, 0)

		// Action
		res, err := planner.API.ConfirmIacRunWithResponse(t.Context(), proj.project.ID, proj.stackID, runID)

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusForbidden, res.StatusCode())
		require.Equal(t, "needs-confirmation", proj.runStatus(t, runID))
	})

	t.Run("should refuse a planner starting a run that applies by itself", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newIacProject(t, tn)
		planner := proj.project.NewUser(t, fixture.WithRoles("iac-planner"))
		updated, err := tn.Admin.API.UpdateIacStackWithBodyWithResponse(t.Context(), proj.project.ID, proj.stackID, "application/json",
			fixturepam.JSONBody(t, map[string]any{"autoApply": true}))
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, updated.StatusCode(), "turning on auto-apply: %s", apierr.Body(updated.Body))

		// Action
		applying, _, _ := proj.startRun(t, planner, "plan-and-apply")
		speculative, body, _ := proj.startRun(t, planner, "speculative")

		// Assert
		require.Equal(t, http.StatusForbidden, applying)
		require.Equalf(t, http.StatusOK, speculative, "a planner's speculative plan: %s", apierr.Body(body))
		require.Equal(t, 1, proj.runCount(t), "a run that applies by itself was queued for a planner")
	})

	t.Run("should wait for confirmation on a plan that only changes an output", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newIacProject(t, tn)
		runID := proj.mustStartRun(t, tn.Admin, "plan-and-apply")
		plan := proj.claim(t)
		outputOnly, err := json.Marshal(map[string]any{
			"format_version": "1.2",
			"resource_changes": []any{map[string]any{
				"address": "null_resource.example",
				"change":  map[string]any{"actions": []string{"no-op"}},
			}},
			"output_changes": map[string]any{
				"url":   map[string]any{"actions": []string{"update"}, "before": "http://old", "after": "http://new"},
				"token": map[string]any{"actions": []string{"create"}, "after": "hunter2", "after_sensitive": true},
			},
		})
		require.NoError(t, err)

		// Action
		plan.uploadPlanJSON(t, outputOnly)
		plan.finish(t, 0)

		// Assert
		require.Equal(t, "needs-confirmation", proj.runStatus(t, runID))
		res, err := tn.Admin.API.GetIacRunPlanWithResponse(t.Context(), proj.project.ID, proj.stackID, runID)
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, res.StatusCode(), "reading the plan: %s", apierr.Body(res.Body))
		body := string(res.Body)
		require.Contains(t, body, `"name":"url"`)
		require.Contains(t, body, "http://new")
		require.Contains(t, body, `"name":"token"`)
		require.NotContains(t, body, "hunter2")
	})

	t.Run("should refuse a member of another project reading this project's runs", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newIacProject(t, tn)
		other := fixture.NewProject(t, tn, fixture.WithProjectType("infra-management"))
		outsider := other.NewUser(t, fixture.WithRoles(roleOperator))
		runID := proj.planned(t, "plan-and-apply")

		// Action
		run, err := outsider.API.GetIacRunWithResponse(t.Context(), proj.project.ID, proj.stackID, runID)
		require.NoError(t, err)
		crossed, err := outsider.API.GetIacRunWithResponse(t.Context(), other.ID, proj.stackID, runID)

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusForbidden, run.StatusCode())
		require.Equal(t, http.StatusNotFound, crossed.StatusCode(), "a run was readable through another project's path")
	})
}

func TestIacSettings_Executor(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should refuse a gateway that does not report it can run infrastructure-as-code jobs", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		project := fixture.NewProject(t, tn, fixture.WithProjectType("infra-management"))
		gw := fixturepam.NewConnectedGateway(t, tn)

		// Action
		res, err := tn.Admin.API.UpdateIacSettingsWithBodyWithResponse(t.Context(), project.ID, "application/json",
			fixturepam.JSONBody(t, map[string]any{"gatewayId": gw.ID.String()}))

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusBadRequest, res.StatusCode())
		settings, err := tn.Admin.API.GetIacSettingsWithResponse(t.Context(), project.ID)
		require.NoError(t, err)
		require.NotNil(t, settings.JSON200)
		require.Nil(t, settings.JSON200.Settings.GatewayId, "the gateway was saved as the executor")
	})

	t.Run("should not hand a project's job to a gateway that is not its executor", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newIacProject(t, tn)
		other := iacGateway(t, tn, map[string]any{"iacRuns": true})
		runID := proj.mustStartRun(t, tn.Admin, "plan-and-apply")

		// Action
		res, err := other.API.ClaimIacJobWithResponse(t.Context())

		// Assert
		require.NoError(t, err)
		require.NotNilf(t, res.JSON200, "claiming returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
		require.Nil(t, res.JSON200.Job, "another gateway was handed the job")
		require.Equal(t, "pending", proj.runStatus(t, runID))
	})

	t.Run("should stop handing jobs to an identity that may no longer run gateways", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newIacProject(t, tn)
		relayName := "rl-" + id.Short() + id.Short()
		relay, err := tn.Admin.API.CreateRelayWithBodyWithResponse(t.Context(), "application/json",
			fixturepam.JSONBody(t, map[string]any{"name": relayName, "host": relayName + ".relay.test", "authMethod": map[string]any{"method": "token"}}))
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, relay.StatusCode(), "creating a relay: %s", apierr.Body(relay.Body))
		identity := tn.NewMachineIdentity(t, harness.OrgRole("admin"))
		reg, err := identity.API.RegisterGatewayWithResponse(t.Context(),
			api.RegisterGatewayJSONRequestBody{Name: "gw-" + id.Short() + id.Short(), RelayName: &relayName})
		require.NoError(t, err)
		require.NotNilf(t, reg.JSON200, "registering the gateway returned %d: %s", reg.StatusCode(), apierr.Body(reg.Body))
		_, err = identity.API.GatewayHeartbeatWithBodyWithResponse(t.Context(), "application/json",
			fixturepam.JSONBody(t, map[string]any{"capabilities": map[string]any{"iacRuns": true}}))
		require.NoError(t, err)
		assigned, err := tn.Admin.API.UpdateIacSettingsWithBodyWithResponse(t.Context(), proj.project.ID, "application/json",
			fixturepam.JSONBody(t, map[string]any{"gatewayId": reg.JSON200.GatewayId}))
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, assigned.StatusCode(), "choosing the executor: %s", apierr.Body(assigned.Body))
		runID := proj.mustStartRun(t, tn.Admin, "plan-and-apply")
		demoted, err := tn.Admin.API.UpdateMachineIdentityWithResponse(t.Context(), identity.ID.String(),
			api.UpdateMachineIdentityJSONRequestBody{Role: new("no-access")})
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, demoted.StatusCode(), "demoting the identity: %s", apierr.Body(demoted.Body))

		// Action
		res, err := identity.API.ClaimIacJobWithResponse(t.Context())

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusForbidden, res.StatusCode())
		require.Equal(t, "pending", proj.runStatus(t, runID), "the job was handed out")
	})

	t.Run("should not hand out a queued job once its project is deleted", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newIacProject(t, tn)
		proj.mustStartRun(t, tn.Admin, "plan-and-apply")
		deleted, err := tn.Admin.API.DeleteProjectWithResponse(t.Context(), proj.project.ID, nil)
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, deleted.StatusCode(), "deleting the project: %s", apierr.Body(deleted.Body))

		// Action
		res, err := proj.gateway.ClaimIacJobWithResponse(t.Context())

		// Assert
		require.NoError(t, err)
		require.NotNilf(t, res.JSON200, "claiming returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
		require.Nil(t, res.JSON200.Job, "a deleted project's job was handed out")
	})

	t.Run("should refuse an individual gateway when the organization requires gateway pools", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		project := fixture.NewProject(t, tn, fixture.WithProjectType("infra-management"))
		gw := iacGateway(t, tn, map[string]any{"iacRuns": true})
		required, err := tn.Admin.API.UpdateOrganizationWithResponse(t.Context(), tn.OrgID.String(),
			api.UpdateOrganizationJSONRequestBody{RequireGatewayPools: new(true)})
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, required.StatusCode(), "requiring gateway pools: %s", apierr.Body(required.Body))

		// Action
		res, err := tn.Admin.API.UpdateIacSettingsWithBodyWithResponse(t.Context(), project.ID, "application/json",
			fixturepam.JSONBody(t, map[string]any{"gatewayId": gw.ID.String()}))

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusBadRequest, res.StatusCode())
		require.Contains(t, apierr.Body(res.Body), "requires resources to connect through a gateway pool")
		settings, err := tn.Admin.API.GetIacSettingsWithResponse(t.Context(), project.ID)
		require.NoError(t, err)
		require.NotNil(t, settings.JSON200)
		require.Nil(t, settings.JSON200.Settings.GatewayId, "the gateway was saved as the executor")
	})
}
