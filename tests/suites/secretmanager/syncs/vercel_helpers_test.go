package syncs_test

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"slices"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fakes/vercel"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/Infisical/infisical/tests/internal/wait"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

// Vercel syncs are tested for what is Vercel's own: which records of a project or team
// a sync owns, how it writes over records it did not create, and the scopes a record
// can cover (environments, a preview branch, custom environments, shared variables).
// Kept apart from helpers_test.go because every generated Vercel type differs from
// GitHub's, so the two share only the options and whenIdle.

const (
	vercelProject = "prj_app"
	vercelTeam    = "team_harness"
)

// setupVercel returns a project, a Vercel connection, and a handle on the account it uses.
func setupVercel(t *testing.T) (*fixture.Project, *fixture.AppConnection, *vercel.ControlPlane) {
	t.Helper()
	tn := harness.From(t).NewTenant(t)
	proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
	conn := fixture.NewAppConnection(t, tn, fixture.VercelAPITokenAppConnection)
	return proj, conn, vercel.Open(t, conn.FakenetAdmin(t), conn.Nonce())
}

// vercelDestination is a sync's destinationConfig.
type vercelDestination map[string]any

// vercelEnv writes to one environment of vercelProject: production, preview,
// development, or a custom environment's id.
func vercelEnv(env string) vercelDestination {
	return vercelDestination{"scope": "project", "app": vercelProject, "appName": "app", "env": env, "teamId": vercelTeam}
}

// vercelPreview writes to the preview environment of one Git branch.
func vercelPreview(branch string) vercelDestination {
	d := vercelEnv("preview")
	d["branch"] = branch
	return d
}

// vercelShared writes team shared variables for the targets, seen by vercelProject.
func vercelShared(targets ...string) vercelDestination {
	return vercelDestination{
		"scope": "team", "teamId": vercelTeam, "teamName": "Harness",
		"targetEnvironments": append([]string{}, targets...), "targetProjects": []string{vercelProject},
	}
}

// sensitive marks every variable the sync writes as sensitive, whose value Vercel never
// returns.
func (d vercelDestination) sensitive() vercelDestination { return d.with("sensitive", true) }

// allCustomEnvironments applies team shared variables to every custom environment too.
func (d vercelDestination) allCustomEnvironments() vercelDestination {
	return d.with("applyToAllCustomEnvironments", true)
}

func (d vercelDestination) with(key string, value any) vercelDestination {
	out := vercelDestination{}
	for k, v := range d {
		out[k] = v
	}
	out[key] = value
	return out
}

type vercelSyncConfig struct {
	syncConfig
	initial string
}

// vercelOption is either a shared syncOption or initialSync.
type vercelOption interface{ applyVercel(*vercelSyncConfig) }

func (o syncOption) applyVercel(c *vercelSyncConfig) { o(&c.syncConfig) }

func (b initialSyncBehavior) applyVercel(c *vercelSyncConfig) { c.initial = string(b) }

type vercelSync struct {
	ID   uuid.UUID
	proj *fixture.Project
}

func newVercelSync(tt *testing.T, p *fixture.Project, conn *fixture.AppConnection, dest vercelDestination, opts ...vercelOption) *vercelSync {
	tt.Helper()
	status, body := createVercelSync(tt, p, conn, dest, opts...)
	require.Equalf(tt, http.StatusOK, status, "creating a Vercel sync: %s", apierr.Body(body))

	var out struct {
		SecretSync struct {
			ID uuid.UUID `json:"id"`
		} `json:"secretSync"`
	}
	require.NoError(tt, json.Unmarshal(body, &out))
	return &vercelSync{ID: out.SecretSync.ID, proj: p}
}

// createVercelSync is newVercelSync for a test about whether the create is accepted.
// Sent as JSON because the generated body's destination config is a union and would
// serialise as {}.
func createVercelSync(tt *testing.T, p *fixture.Project, conn *fixture.AppConnection, dest vercelDestination, opts ...vercelOption) (int, []byte) {
	tt.Helper()
	cfg := vercelSyncConfig{
		syncConfig: syncConfig{environment: "dev", secretPath: "/", name: "sync-" + id.Short()},
		initial:    "overwrite-destination",
	}
	for _, o := range opts {
		o.applyVercel(&cfg)
	}

	options := map[string]any{"initialSyncBehavior": cfg.initial}
	if cfg.keySchema != "" {
		options["keySchema"] = cfg.keySchema
	}
	if cfg.disableSecretDeletion {
		options["disableSecretDeletion"] = true
	}
	raw, err := json.Marshal(map[string]any{
		"name":              cfg.name,
		"projectId":         p.ID,
		"connectionId":      conn.ID,
		"environment":       cfg.environment,
		"secretPath":        cfg.secretPath,
		"isAutoSyncEnabled": cfg.autoSync,
		"destinationConfig": dest,
		"syncOptions":       options,
	})
	require.NoError(tt, err)
	res, err := p.Tenant().Admin.API.CreateVercelSecretSyncWithBodyWithResponse(tt.Context(), "application/json", bytes.NewReader(raw))
	require.NoError(tt, err, "creating a Vercel sync")
	return res.StatusCode(), res.Body
}

// vercelSyncCount is how many Vercel syncs the project holds.
func vercelSyncCount(tt *testing.T, p *fixture.Project) int {
	tt.Helper()
	res, err := p.Tenant().Admin.API.ListVercelSecretSyncsWithResponse(tt.Context(), &api.ListVercelSecretSyncsParams{ProjectId: p.ID})
	require.NoError(tt, err, "listing Vercel syncs")
	var out struct {
		SecretSyncs []json.RawMessage `json:"secretSyncs"`
	}
	require.NoErrorf(tt, json.Unmarshal(res.Body, &out), "listing Vercel syncs: %s", apierr.Body(res.Body))
	return len(out.SecretSyncs)
}

type vercelSyncView struct {
	SyncStatus        *string `json:"syncStatus"`
	LastSyncMessage   *string `json:"lastSyncMessage"`
	ImportStatus      *string `json:"importStatus"`
	LastImportMessage *string `json:"lastImportMessage"`
	RemoveStatus      *string `json:"removeStatus"`
	LastRemoveMessage *string `json:"lastRemoveMessage"`
}

func (s *vercelSync) start(tt *testing.T) {
	tt.Helper()
	var res *api.SyncVercelSecretSyncResponse
	whenIdle(tt, "triggering a Vercel sync", func(ctx context.Context) (int, []byte, error) {
		var err error
		res, err = s.proj.Tenant().Admin.API.SyncVercelSecretSyncWithResponse(ctx, s.ID)
		if err != nil {
			return 0, nil, err
		}
		return res.StatusCode(), res.Body, nil
	})
	require.Equalf(tt, http.StatusOK, res.StatusCode(), "triggering a Vercel sync: %s", apierr.Body(res.Body))
}

// trigger runs the sync and requires it to succeed.
func (s *vercelSync) trigger(tt *testing.T) {
	tt.Helper()
	got := s.triggerExpectingFailure(tt)
	require.NotEqualf(tt, "failed", got.status, "the sync failed: %s", got.message)
}

func (s *vercelSync) triggerExpectingFailure(tt *testing.T) outcome {
	tt.Helper()
	s.start(tt)
	return s.await(tt, "the sync to finish", func(v vercelSyncView) (*string, *string) { return v.SyncStatus, v.LastSyncMessage })
}

// importSecrets runs an import from Vercel and returns how it ended.
func (s *vercelSync) importSecrets(tt *testing.T, behavior string) outcome {
	tt.Helper()
	var res *api.ImportVercelSecretSyncSecretsResponse
	whenIdle(tt, "importing secrets", func(ctx context.Context) (int, []byte, error) {
		var err error
		res, err = s.proj.Tenant().Admin.API.ImportVercelSecretSyncSecretsWithResponse(ctx, s.ID,
			&api.ImportVercelSecretSyncSecretsParams{ImportBehavior: api.ImportVercelSecretSyncSecretsParamsImportBehavior(behavior)})
		if err != nil {
			return 0, nil, err
		}
		return res.StatusCode(), res.Body, nil
	})
	require.Equalf(tt, http.StatusOK, res.StatusCode(), "importing secrets: %s", apierr.Body(res.Body))
	return s.await(tt, "the import to finish", func(v vercelSyncView) (*string, *string) { return v.ImportStatus, v.LastImportMessage })
}

// removeSecrets deletes what the sync wrote to Vercel and returns how it ended.
func (s *vercelSync) removeSecrets(tt *testing.T) outcome {
	tt.Helper()
	var res *api.RemoveVercelSecretSyncSecretsResponse
	whenIdle(tt, "removing synced secrets", func(ctx context.Context) (int, []byte, error) {
		var err error
		res, err = s.proj.Tenant().Admin.API.RemoveVercelSecretSyncSecretsWithResponse(ctx, s.ID)
		if err != nil {
			return 0, nil, err
		}
		return res.StatusCode(), res.Body, nil
	})
	require.Equalf(tt, http.StatusOK, res.StatusCode(), "removing synced secrets: %s", apierr.Body(res.Body))
	return s.await(tt, "the remove to finish", func(v vercelSyncView) (*string, *string) { return v.RemoveStatus, v.LastRemoveMessage })
}

// deleteRemovingSecrets deletes the sync with removeSecrets, which runs on the queue, and
// waits until it is gone.
func (s *vercelSync) deleteRemovingSecrets(tt *testing.T) {
	tt.Helper()
	param := api.DeleteVercelSecretSyncParamsRemoveSecretsTrue
	var res *api.DeleteVercelSecretSyncResponse
	whenIdle(tt, "deleting a Vercel sync", func(ctx context.Context) (int, []byte, error) {
		var err error
		res, err = s.proj.Tenant().Admin.API.DeleteVercelSecretSyncWithResponse(ctx, s.ID,
			&api.DeleteVercelSecretSyncParams{RemoveSecrets: &param})
		if err != nil {
			return 0, nil, err
		}
		return res.StatusCode(), res.Body, nil
	})
	require.Equalf(tt, http.StatusOK, res.StatusCode(), "deleting a Vercel sync: %s", apierr.Body(res.Body))
	wait.Until(tt, "the Vercel sync to be deleted", func() bool {
		got, err := s.proj.Tenant().Admin.API.GetVercelSecretSyncWithResponse(tt.Context(), s.ID)
		return err == nil && got.StatusCode() == http.StatusNotFound
	})
}

// update sends a raw update body, so a test can send one field without the others.
func (s *vercelSync) update(tt *testing.T, body map[string]any) (int, []byte) {
	tt.Helper()
	raw, err := json.Marshal(body)
	require.NoError(tt, err)
	res, err := s.proj.Tenant().Admin.API.UpdateVercelSecretSyncWithBodyWithResponse(tt.Context(), s.ID, "application/json", bytes.NewReader(raw))
	require.NoError(tt, err, "updating a Vercel sync")
	return res.StatusCode(), res.Body
}

func (s *vercelSync) await(tt *testing.T, what string, read func(vercelSyncView) (status, message *string)) outcome {
	tt.Helper()
	got, err := wait.For(tt.Context(), func(ctx context.Context) (outcome, bool, error) {
		res, err := s.proj.Tenant().Admin.API.GetVercelSecretSyncWithResponse(ctx, s.ID)
		if err != nil {
			return outcome{}, false, err
		}
		var v struct {
			SecretSync vercelSyncView `json:"secretSync"`
		}
		if err := json.Unmarshal(res.Body, &v); err != nil {
			return outcome{}, false, err
		}
		var out outcome
		status, message := read(v.SecretSync)
		if status != nil {
			out.status = *status
		}
		if message != nil {
			out.message = *message
		}
		return out, out.status == "succeeded" || out.status == "failed", nil
	})
	require.NoError(tt, err, "waiting for "+what)
	return got
}

// covers reports whether a record applies to an environment (a standard one, or a custom
// environment's id) on a branch, where "" is the record every preview branch shares.
func covers(e vercel.Env, env, branch string) bool {
	return (slices.Contains(e.Target, env) || slices.Contains(e.CustomEnvironmentIDs, env)) && e.GitBranch == branch
}

// vercelValues is what a deployment of vercelProject to one environment and branch reads:
// each key's value. Vercel never holds two records for one key in the same scope, so
// finding two fails the test, since it means the sync wrote a duplicate.
func vercelValues(tt *testing.T, cp *vercel.ControlPlane, env, branch string) map[string]string {
	tt.Helper()
	out := map[string]string{}
	for _, e := range cp.Envs(tt, vercelProject) {
		if !covers(e, env, branch) {
			continue
		}
		_, dup := out[e.Key]
		require.Falsef(tt, dup, "two records for %s in %s (branch %q): %+v", e.Key, env, branch, cp.Envs(tt, vercelProject))
		out[e.Key] = e.Value
	}
	return out
}

// vercelRecord is the one record holding a key for an environment and branch.
func vercelRecord(tt *testing.T, cp *vercel.ControlPlane, env, branch, key string) vercel.Env {
	tt.Helper()
	var found []vercel.Env
	for _, e := range cp.Envs(tt, vercelProject) {
		if e.Key == key && covers(e, env, branch) {
			found = append(found, e)
		}
	}
	require.Lenf(tt, found, 1, "records for %s in %s (branch %q): %+v", key, env, branch, cp.Envs(tt, vercelProject))
	return found[0]
}

// sharedValues is what a deployment of vercelProject to one environment reads from team
// shared variables: each key's value. Two records for one key in the same environment
// fail the test, as in vercelValues.
func sharedValues(tt *testing.T, cp *vercel.ControlPlane, env string) map[string]string {
	tt.Helper()
	out := map[string]string{}
	for _, e := range cp.SharedEnvs(tt) {
		if !slices.Contains(e.Target, env) || !slices.Contains(e.ProjectID, vercelProject) {
			continue
		}
		_, dup := out[e.Key]
		require.Falsef(tt, dup, "two shared records for %s in %s: %+v", e.Key, env, cp.SharedEnvs(tt))
		out[e.Key] = e.Value
	}
	return out
}

// sharedRecords is every team shared variable with a key.
func sharedRecords(tt *testing.T, cp *vercel.ControlPlane, key string) []vercel.SharedEnv {
	tt.Helper()
	var out []vercel.SharedEnv
	for _, e := range cp.SharedEnvs(tt) {
		if e.Key == key {
			out = append(out, e)
		}
	}
	return out
}

// ownedShared is a team shared variable scoped exactly as a vercelShared sync for the
// targets writes it, so the sync treats it as its own.
func ownedShared(key, value string, targets ...string) vercel.SharedEnv {
	return vercel.SharedEnv{Key: key, Value: value, Target: targets, ProjectID: []string{vercelProject}}
}
