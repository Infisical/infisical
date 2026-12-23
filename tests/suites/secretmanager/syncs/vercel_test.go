package syncs_test

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fakes/vercel"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/fixture/secretmanager"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/infra/fakenet"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/spec"
	"github.com/Infisical/infisical/tests/internal/wait"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

// Vercel gets tests only for its own logic, per docs/fakes.md; the sync plumbing is
// covered through GitHub.

const vercelProject = "prj_app"

// The sync checks names against Vercel's rule itself and reports this, naming the secret.
const vercelInvalidKeyMessage = "Vercel environment variable names can only contain letters, digits, and underscores, and can't start with a digit."

func setupVercel(t *testing.T) (*fixture.Project, uuid.UUID, *vercel.ControlPlane) {
	t.Helper()
	tn := harness.From(t).NewTenant(t)
	proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
	conn := fixture.NewAppConnection(t, tn, fixture.VercelAPITokenAppConnection)
	return proj, newVercelSync(t, proj, conn), vercel.Open(t, conn.FakenetAdmin(t), conn.Nonce())
}

// newVercelSync syncs dev:/ to the production environment of one Vercel project. Sent as
// JSON because the generated body's destination config is a union and would serialise
// as {}.
func newVercelSync(t *testing.T, proj *fixture.Project, conn *fixture.AppConnection) uuid.UUID {
	t.Helper()
	res := createVercelSync(t, proj, conn, "sync-"+uuid.NewString()[:8], map[string]any{
		"scope": "project", "app": vercelProject, "appName": "app", "env": "production", "teamId": "team_harness",
	})
	require.NotNilf(t, res.JSON200, "creating a Vercel sync returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	return res.JSON200.SecretSync.Id
}

func createVercelSync(t *testing.T, proj *fixture.Project, conn *fixture.AppConnection, name string, config map[string]any) *api.CreateVercelSecretSyncResponse {
	t.Helper()
	raw, err := json.Marshal(map[string]any{
		"name":              name,
		"projectId":         proj.ID,
		"connectionId":      conn.ID,
		"environment":       "dev",
		"secretPath":        "/",
		"isAutoSyncEnabled": false,
		"syncOptions":       map[string]any{"initialSyncBehavior": "overwrite-destination"},
		"destinationConfig": config,
	})
	require.NoError(t, err)
	res, err := proj.Tenant().Admin.API.CreateVercelSecretSyncWithBodyWithResponse(t.Context(), "application/json", bytes.NewReader(raw))
	require.NoError(t, err, "creating a Vercel sync")
	return res
}

func TestVercelSecretSync_TeamAccess(t *testing.T) {
	t.Parallel()

	t.Run("should refuse a team sync without shared variable access and accept a retry after access is granted", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := harness.From(t).NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		conn := fixture.NewAppConnection(t, tn, fixture.VercelAPITokenAppConnection)
		fake := vercel.Open(t, conn.FakenetAdmin(t), conn.Nonce())
		fake.Fail(t, http.MethodGet, "/v1/env", http.StatusForbidden, fakenet.Times(1))
		config := map[string]any{"scope": "team", "teamId": "team_harness", "targetEnvironments": []string{"production"}}

		// Action
		refused := createVercelSync(t, proj, conn, "team-sync", config)

		// Assert
		require.Equal(t, http.StatusBadRequest, refused.StatusCode())
		require.Contains(t, string(refused.Body), "Use Project scope for a project-scoped token")
		retried := createVercelSync(t, proj, conn, "team-sync", config)
		require.NotNilf(t, retried.JSON200, "retry returned %d: %s", retried.StatusCode(), apierr.Body(retried.Body))
		require.Equal(t, 2, fake.Received(t, http.MethodGet, "/v1/env"))
	})
}

// syncVercel runs the sync and waits for the status it ends with.
func syncVercel(t *testing.T, proj *fixture.Project, syncID uuid.UUID) outcome {
	t.Helper()
	whenIdle(t, "triggering a Vercel sync", func(ctx context.Context) (int, []byte, error) {
		res, err := proj.Tenant().Admin.API.SyncVercelSecretSyncWithResponse(ctx, syncID)
		if err != nil {
			return 0, nil, err
		}
		return res.StatusCode(), res.Body, nil
	})

	got, err := wait.For(t.Context(), func(ctx context.Context) (outcome, bool, error) {
		res, err := proj.Tenant().Admin.API.GetVercelSecretSyncWithResponse(ctx, syncID)
		if err != nil || res.JSON200 == nil {
			return outcome{}, false, err
		}
		var out outcome
		if s := res.JSON200.SecretSync.SyncStatus; s != nil {
			out.status = *s
		}
		if m := res.JSON200.SecretSync.LastSyncMessage; m != nil {
			out.message = *m
		}
		return out, out.status == "succeeded" || out.status == "failed", nil
	})
	require.NoError(t, err, "waiting for the Vercel sync to finish")
	return got
}

func TestVercelSecretSync_Keys(t *testing.T) {
	t.Parallel()

	for _, key := range []string{"1API_KEY", "API-KEY"} {
		t.Run("should fail without writing anything when Vercel would refuse the name "+key, func(t *testing.T) {
			t.Parallel()
			spec.Why(t, `Vercel refuses a name that breaks its rule. The sync checks every name before
				its first write, so one bad name cannot leave the others half applied, and the
				failure names the secret to rename.`)

			// Setup
			proj, syncID, fake := setupVercel(t)
			secretmanager.CreateSecret(t, proj, "dev", key, "value")

			// Action
			got := syncVercel(t, proj, syncID)

			// Assert
			require.Equal(t, "failed", got.status)
			require.Contains(t, got.message, vercelInvalidKeyMessage)
			require.Contains(t, got.message, key)
			require.Zero(t, fake.Received(t, "POST", "/v10/projects/"+vercelProject+"/env"))
			require.Empty(t, fake.Envs(t, vercelProject))
		})
	}

	t.Run("should create an encrypted variable for the sync's environment when Vercel accepts the name", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj, syncID, fake := setupVercel(t)
		secretmanager.CreateSecret(t, proj, "dev", "API_KEY", "value")

		// Action
		got := syncVercel(t, proj, syncID)

		// Assert
		require.Equalf(t, "succeeded", got.status, "the sync failed: %s", got.message)
		envs := fake.Envs(t, vercelProject)
		require.Len(t, envs, 1)
		require.Equal(t, vercel.Env{Key: "API_KEY", Value: "value", Type: "encrypted", Target: []string{"production"}},
			vercel.Env{Key: envs[0].Key, Value: envs[0].Value, Type: envs[0].Type, Target: envs[0].Target})
	})
}

func TestVercelSecretSync_IntegrationOwnedRecords(t *testing.T) {
	t.Parallel()

	t.Run("should update a variable created through another Vercel integration in place", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `Variables created by Infisical's old Vercel integration carry its configurationId,
			and Vercel's upsert refuses to write over them with "already exists", so the sync
			updates them by id instead.`)

		// Setup
		proj, syncID, fake := setupVercel(t)
		fake.Seed(t, vercel.SeedEnv(vercelProject, vercel.Env{
			ID: "env_legacy", Key: "API_KEY", Value: "old", Target: []string{"production"}, ConfigurationID: "icfg_legacy",
		}))
		secretmanager.CreateSecret(t, proj, "dev", "API_KEY", "new")

		// Action
		got := syncVercel(t, proj, syncID)

		// Assert
		require.Equalf(t, "succeeded", got.status, "the sync failed: %s", got.message)
		envs := fake.Envs(t, vercelProject)
		require.Len(t, envs, 1)
		require.Equal(t, vercel.Env{ID: "env_legacy", Key: "API_KEY", Value: "new", ConfigurationID: "icfg_legacy"},
			vercel.Env{ID: envs[0].ID, Key: envs[0].Key, Value: envs[0].Value, ConfigurationID: envs[0].ConfigurationID})
	})

	t.Run("should keep the other environments of a variable created through another Vercel integration", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj, syncID, fake := setupVercel(t)
		fake.Seed(t, vercel.SeedEnv(vercelProject, vercel.Env{
			ID: "env_legacy", Key: "API_KEY", Value: "old", Target: []string{"production", "preview"}, ConfigurationID: "icfg_legacy",
		}))
		secretmanager.CreateSecret(t, proj, "dev", "API_KEY", "new")

		// Action
		got := syncVercel(t, proj, syncID)

		// Assert
		require.Equalf(t, "succeeded", got.status, "the sync failed: %s", got.message)
		byID := map[string]vercel.Env{}
		for _, e := range fake.Envs(t, vercelProject) {
			byID[e.ID] = vercel.Env{Value: e.Value, Target: e.Target, ConfigurationID: e.ConfigurationID}
		}
		require.Len(t, byID, 2)
		require.Equal(t, vercel.Env{Value: "old", Target: []string{"preview"}, ConfigurationID: "icfg_legacy"}, byID["env_legacy"])
		delete(byID, "env_legacy")
		for _, e := range byID {
			require.Equal(t, vercel.Env{Value: "new", Target: []string{"production"}}, e)
		}
	})
}
