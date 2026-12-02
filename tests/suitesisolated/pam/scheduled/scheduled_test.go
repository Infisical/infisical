package scheduled_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"testing"
	"time"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/Infisical/infisical/tests/internal/wait"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

// absenceWindow is how long a wrongly queued scan or rotation would take to show up.
const absenceWindow = 15 * time.Second

func runJob(t *testing.T, h *harness.Stack, job api.TriggerAdminCronJobParamsJobName) {
	t.Helper()
	res, err := h.InstanceAdmin(t).API.TriggerAdminCronJobWithResponse(t.Context(), job)
	require.NoError(t, err)
	require.Equalf(t, http.StatusOK, res.StatusCode(), "running %s returned %s", job, apierr.Body(res.Body))
}

func jsonBody(t *testing.T, v any) *bytes.Reader {
	t.Helper()
	raw, err := json.Marshal(v)
	require.NoError(t, err)
	return bytes.NewReader(raw)
}

// env is a Postgres account reachable through a real gateway, the credential discovery scans with.
type env struct {
	tn     *harness.Tenant
	gw     pam.Gateway
	target *fixture.PostgresTarget
	cred   pam.Account
}

func newEnv(t *testing.T, h *harness.Stack, templateOpts ...pam.Option) env {
	t.Helper()
	tn := h.NewTenant(t)
	gw := pam.NewGateway(t, tn)
	target := fixture.OpenPostgresTarget(t, tn)
	tmpl := pam.NewTemplate(t, tn, gw, append([]pam.Option{pam.WithPolicies(map[string]any{})}, templateOpts...)...)
	return env{tn: tn, gw: gw, target: target, cred: pam.NewAccount(t, tn, target, pam.NewFolder(t, tn), tmpl)}
}

func (e env) newSource(t *testing.T, schedule string) uuid.UUID {
	t.Helper()
	res, err := e.tn.Admin.API.CreatePostgresPamDiscoverySourceWithBodyWithResponse(t.Context(), "application/json", jsonBody(t, map[string]any{
		"name": "src-" + id.Short(), "credentialAccountId": e.cred.ID, "gatewayId": e.gw.ID, "schedule": schedule,
		"configuration": map[string]any{"hosts": []string{e.target.Host}, "credentialAccountIds": []uuid.UUID{e.cred.ID}},
	}))
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "creating a discovery source returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	return res.JSON200.Source.Id
}

type run struct {
	Status      string  `json:"status"`
	TriggeredBy string  `json:"triggeredBy"`
	Error       *string `json:"errorMessage"`
}

func (e env) runs(ctx context.Context, t *testing.T, sourceID uuid.UUID) []run {
	t.Helper()
	res, err := e.tn.Admin.API.ListPamDiscoveryRunsWithResponse(ctx, sourceID, nil)
	require.NoError(t, err)
	require.Equalf(t, http.StatusOK, res.StatusCode(), "listing runs: %s", apierr.Body(res.Body))
	var body struct {
		Runs []run `json:"runs"`
	}
	require.NoError(t, json.Unmarshal(res.Body, &body))
	return body.Runs
}

// finishedRun waits for the source's latest run to finish and returns it.
func (e env) finishedRun(t *testing.T, sourceID uuid.UUID) run {
	t.Helper()
	var last run
	wait.Until(t, "the source's run to finish", func() bool {
		runs := e.runs(t.Context(), t, sourceID)
		if len(runs) == 0 {
			return false
		}
		last = runs[0]
		return last.Status != "running"
	})
	return last
}

func (e env) scanNow(t *testing.T, sourceID uuid.UUID) {
	t.Helper()
	res, err := e.tn.Admin.API.ScanPostgresPamDiscoverySourceWithResponse(t.Context(), sourceID)
	require.NoError(t, err)
	require.Equalf(t, http.StatusOK, res.StatusCode(), "starting a scan: %s", apierr.Body(res.Body))
	e.finishedRun(t, sourceID)
}

// requireRunCountStays proves a source got no new run within the window.
func (e env) requireRunCountStays(t *testing.T, sourceID uuid.UUID, want int, why string) {
	t.Helper()
	_, err := wait.For(t.Context(), func(ctx context.Context) (struct{}, bool, error) {
		res, err := e.tn.Admin.API.ListPamDiscoveryRunsWithResponse(ctx, sourceID, nil)
		if err != nil {
			return struct{}{}, false, err
		}
		if res.StatusCode() != http.StatusOK {
			return struct{}{}, false, fmt.Errorf("listing runs returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
		}
		var body struct {
			Runs []run `json:"runs"`
		}
		return struct{}{}, json.Unmarshal(res.Body, &body) == nil && len(body.Runs) != want, nil
	}, wait.Timeout(absenceWindow))
	require.ErrorIs(t, err, wait.ErrTimeout, why)
	require.Len(t, e.runs(t.Context(), t, sourceID), want, why)
}

func (e env) heartbeat(t *testing.T) struct{ LastCheckedAt, NextCheckAt *time.Time } {
	t.Helper()
	res, err := e.tn.Admin.API.GetPamAccountCredentialHealthWithResponse(t.Context(), e.cred.ID)
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "reading health returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	return struct{ LastCheckedAt, NextCheckAt *time.Time }{res.JSON200.Heartbeat.LastCheckedAt, res.JSON200.Heartbeat.NextCheckAt}
}

func TestPamDiscoveryScheduledScanJob(t *testing.T) {
	h := harness.From(t)

	t.Run("should scan a daily source that has never run and stage a role found on the target", func(t *testing.T) {
		// Setup
		e := newEnv(t, h)
		role, _ := e.target.NewRole(t)
		source := e.newSource(t, "daily")

		// Action
		runJob(t, h, api.TriggerAdminCronJobParamsJobNamePamDiscoveryScheduledScan)

		// Assert
		got := e.finishedRun(t, source)
		require.Equalf(t, "completed", got.Status, "run error: %v", got.Error)
		require.Equal(t, "schedule", got.TriggeredBy)
		res, err := e.tn.Admin.API.ListPamDiscoveredAccountsWithResponse(t.Context(), source, &api.ListPamDiscoveredAccountsParams{Limit: new(float32(100))})
		require.NoError(t, err)
		require.Contains(t, string(res.Body), role)
	})

	t.Run("should leave a manual source and a daily source that ran today unscanned", func(t *testing.T) {
		// Setup
		e := newEnv(t, h)
		manual := e.newSource(t, "manual")
		ranToday := e.newSource(t, "daily")
		e.scanNow(t, ranToday)
		due := e.newSource(t, "weekly")

		// Action
		runJob(t, h, api.TriggerAdminCronJobParamsJobNamePamDiscoveryScheduledScan)

		// Assert
		require.Equal(t, "schedule", e.finishedRun(t, due).TriggeredBy)
		e.requireRunCountStays(t, manual, 0, "the scheduled run scanned a manual source")
		e.requireRunCountStays(t, ranToday, 1, "the scheduled run rescanned a source inside its window")
	})
}

// A rotation or health check is scheduled at least an hour out, so these only pin that the jobs leave one alone.
func TestPamAccountScheduledJobs(t *testing.T) {
	h := harness.From(t)
	scheduled := pam.WithSettings(map[string]any{
		"rotation":  map[string]any{"enabled": true, "intervalSeconds": 86400},
		"heartbeat": map[string]any{"enabled": true, "intervalSeconds": 3600},
	})

	t.Run("should not rotate or health check an account whose schedule is not due", func(t *testing.T) {
		// Setup
		e := newEnv(t, h, scheduled)
		set, err := e.tn.Admin.API.SetPamAccountRotationAccountWithResponse(t.Context(), e.cred.ID,
			api.SetPamAccountRotationAccountJSONRequestBody{RotationAccountId: &e.cred.ID})
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, set.StatusCode(), "setting the rotation account: %s", apierr.Body(set.Body))
		before := e.heartbeat(t)

		// Action
		runJob(t, h, api.TriggerAdminCronJobParamsJobNamePamCredentialRotationQueueRotations)
		runJob(t, h, api.TriggerAdminCronJobParamsJobNamePamHeartbeatQueueChecks)

		// Assert
		_, err = wait.For(t.Context(), func(ctx context.Context) (struct{}, bool, error) {
			return struct{}{}, e.target.Login(t, e.cred.Username, e.cred.Password) != nil, nil
		}, wait.Timeout(absenceWindow))
		require.ErrorIs(t, err, wait.ErrTimeout, "the scheduled run rotated an account that was not due")
		rotation, err := e.tn.Admin.API.GetPamAccountRotationWithResponse(t.Context(), e.cred.ID)
		require.NoError(t, err)
		require.NotNilf(t, rotation.JSON200, "reading the rotation returned %d: %s", rotation.StatusCode(), apierr.Body(rotation.Body))
		require.Nil(t, rotation.JSON200.Rotation.LastRotatedAt)
		after := e.heartbeat(t)
		require.Equal(t, before.LastCheckedAt, after.LastCheckedAt, "the scheduled run checked an account that was not due")
		require.NotNil(t, after.NextCheckAt)
	})
}
