package syncs_test

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/fakes/buildkite"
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

// Buildkite gets tests only for its own logic, per docs/fakes.md; the sync plumbing is
// covered through GitHub.

const (
	buildkiteOrg     = "acme"
	buildkiteCluster = "9bf7650d-52ba-40e6-a18e-7a34a109f8bc"
	buildkiteSecrets = "/v2/organizations/" + buildkiteOrg + "/clusters/" + buildkiteCluster + "/secrets"
)

// setupBuildkite seeds the cluster with secrets, then creates a sync of dev:/ to it.
func setupBuildkite(t *testing.T, secrets ...buildkite.Secret) (*fixture.Project, uuid.UUID, *buildkite.ControlPlane) {
	t.Helper()
	return setupBuildkiteForPipelines(t, nil, secrets...)
}

// setupBuildkiteForPipelines is setupBuildkite for a sync whose secrets only the given
// pipelines can read.
func setupBuildkiteForPipelines(t *testing.T, pipelines []map[string]string, secrets ...buildkite.Secret) (*fixture.Project, uuid.UUID, *buildkite.ControlPlane) {
	t.Helper()
	tn := harness.From(t).NewTenant(t)
	proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
	conn := fixture.NewAppConnection(t, tn, fixture.BuildkiteAPITokenAppConnection)
	fake := buildkite.Open(t, conn.FakenetAdmin(t), conn.Nonce())
	fake.Seed(t, buildkite.WithCluster(buildkiteOrg, buildkiteCluster, "Default", secrets...))
	return proj, newBuildkiteSync(t, proj, conn, pipelines), fake
}

// newBuildkiteSync is sent as JSON because the generated body's destination config is a
// union and would serialise as {}.
func newBuildkiteSync(t *testing.T, proj *fixture.Project, conn *fixture.AppConnection, pipelines []map[string]string) uuid.UUID {
	t.Helper()
	destinationConfig := map[string]any{
		"organizationSlug": buildkiteOrg, "clusterId": buildkiteCluster, "clusterName": "Default",
	}
	if pipelines != nil {
		destinationConfig["pipelines"] = pipelines
	}
	raw, err := json.Marshal(map[string]any{
		"name":              "sync-" + uuid.NewString()[:8],
		"projectId":         proj.ID,
		"connectionId":      conn.ID,
		"environment":       "dev",
		"secretPath":        "/",
		"isAutoSyncEnabled": false,
		"syncOptions":       map[string]any{"initialSyncBehavior": "overwrite-destination"},
		"destinationConfig": destinationConfig,
	})
	require.NoError(t, err)
	res, err := proj.Tenant().Admin.API.CreateBuildkiteSecretSyncWithBodyWithResponse(t.Context(), "application/json", bytes.NewReader(raw))
	require.NoError(t, err, "creating a Buildkite sync")
	require.NotNilf(t, res.JSON200, "creating a Buildkite sync returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	return res.JSON200.SecretSync.Id
}

// syncBuildkite runs the sync and waits for the status it ends with.
func syncBuildkite(t *testing.T, proj *fixture.Project, syncID uuid.UUID) outcome {
	t.Helper()
	whenIdle(t, "triggering a Buildkite sync", func(ctx context.Context) (int, []byte, error) {
		res, err := proj.Tenant().Admin.API.SyncBuildkiteSecretSyncWithResponse(ctx, syncID)
		if err != nil {
			return 0, nil, err
		}
		return res.StatusCode(), res.Body, nil
	})

	got, err := wait.For(t.Context(), func(ctx context.Context) (outcome, bool, error) {
		res, err := proj.Tenant().Admin.API.GetBuildkiteSecretSyncWithResponse(ctx, syncID)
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
	require.NoError(t, err, "waiting for the Buildkite sync to finish")
	return got
}

func TestBuildkiteSecretSync_Keys(t *testing.T) {
	t.Parallel()

	for _, key := range []string{"1API_KEY", "BK_TOKEN"} {
		t.Run("should fail without writing anything when Buildkite would refuse the key "+key, func(t *testing.T) {
			t.Parallel()
			spec.Why(t, `Buildkite refuses a key that breaks its rule. The sync checks every key before
				its first write, so one bad key cannot leave the others half applied, and the
				failure names the secret to rename.`)

			// Setup
			proj, syncID, fake := setupBuildkite(t)
			secretmanager.CreateSecret(t, proj, "dev", key, "value")
			secretmanager.CreateSecret(t, proj, "dev", "VALID", "value")

			// Action
			got := syncBuildkite(t, proj, syncID)

			// Assert
			require.Equal(t, "failed", got.status)
			require.Contains(t, got.message, "not a valid Buildkite secret key: "+key)
			require.Zero(t, fake.Received(t, "POST", buildkiteSecrets))
			require.Empty(t, fake.Secrets(t, buildkiteOrg, buildkiteCluster))
		})
	}
}

func TestBuildkiteSecretSync_Writes(t *testing.T) {
	t.Parallel()

	t.Run("should create new secrets, overwrite existing ones and delete the ones Infisical no longer has", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `Buildkite never returns a value, so the sync can't tell an unchanged secret
			from a changed one and writes every value it has.`)

		// Setup
		proj, syncID, fake := setupBuildkite(t,
			buildkite.Secret{Key: "API_KEY", Value: "old"}, buildkite.Secret{Key: "STALE", Value: "x"})
		secretmanager.CreateSecret(t, proj, "dev", "API_KEY", "new")
		secretmanager.CreateSecret(t, proj, "dev", "DB_URL", "postgres://db")

		// Action
		got := syncBuildkite(t, proj, syncID)

		// Assert
		require.Equalf(t, "succeeded", got.status, "the sync failed: %s", got.message)
		require.Equal(t, map[string]string{"API_KEY": "new", "DB_URL": "postgres://db"},
			fake.Secrets(t, buildkiteOrg, buildkiteCluster))
	})

	t.Run("should replace a secret whose key changed only in case", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `Buildkite treats keys that differ only in case as the same key, so the new key
			can only be created once the old one is gone.`)

		// Setup
		proj, syncID, fake := setupBuildkite(t, buildkite.Secret{Key: "api_key", Value: "old"})
		secretmanager.CreateSecret(t, proj, "dev", "API_KEY", "new")

		// Action
		got := syncBuildkite(t, proj, syncID)

		// Assert
		require.Equalf(t, "succeeded", got.status, "the sync failed: %s", got.message)
		require.Equal(t, map[string]string{"API_KEY": "new"}, fake.Secrets(t, buildkiteOrg, buildkiteCluster))
	})

	t.Run("should fail without writing anything when a secret renamed only in case has an access policy", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `Replacing the secret deletes it before its replacement exists. If the create then
			failed, a retry would have no record of the policy and create a secret every build in
			the cluster can read, so a secret with a policy is never replaced.`)

		// Setup
		policy := "- pipeline_slug: deploy\n  build_branch: main"
		proj, syncID, fake := setupBuildkite(t, buildkite.Secret{Key: "api_key", Value: "old", Policy: policy})
		secretmanager.CreateSecret(t, proj, "dev", "API_KEY", "new")

		// Action
		got := syncBuildkite(t, proj, syncID)

		// Assert
		require.Equal(t, "failed", got.status)
		require.Contains(t, got.message, "won't replace one with an access policy: 'API_KEY' (Buildkite has 'api_key')")
		require.Zero(t, fake.Received(t, "POST", buildkiteSecrets))
		kept, ok := fake.Secret(t, buildkiteOrg, buildkiteCluster, "api_key")
		require.True(t, ok)
		require.Equal(t, "old", kept.Value)
		require.Equal(t, policy, kept.Policy)
	})

	t.Run("should give every secret an access policy for the selected pipelines", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `Buildkite secrets belong to a cluster, and an access policy is the only way to
			keep them from the cluster's other pipelines. A secret that already exists gets the
			policy too, or it would stay readable by every pipeline.`)

		// Setup
		pipelines := []map[string]string{
			{"id": "f3a1c2d4-0b6e-4c55-9a8e-2d7b1e4f6a90", "name": "Deploy"},
			{"id": "0c9d8e7f-6a5b-4c3d-8e2f-1a0b9c8d7e6f", "name": "Build"},
		}
		proj, syncID, fake := setupBuildkiteForPipelines(t, pipelines, buildkite.Secret{Key: "API_KEY", Value: "old"})
		secretmanager.CreateSecret(t, proj, "dev", "API_KEY", "new")
		secretmanager.CreateSecret(t, proj, "dev", "DB_URL", "postgres://db")

		// Action
		got := syncBuildkite(t, proj, syncID)

		// Assert
		require.Equalf(t, "succeeded", got.status, "the sync failed: %s", got.message)
		policy := "- pipeline_id: \"0c9d8e7f-6a5b-4c3d-8e2f-1a0b9c8d7e6f\"\n- pipeline_id: \"f3a1c2d4-0b6e-4c55-9a8e-2d7b1e4f6a90\""
		for _, key := range []string{"API_KEY", "DB_URL"} {
			s, ok := fake.Secret(t, buildkiteOrg, buildkiteCluster, key)
			require.Truef(t, ok, "Buildkite has no secret %s", key)
			require.Equalf(t, policy, s.Policy, "the access policy of %s", key)
		}
		require.Equal(t, map[string]string{"API_KEY": "new", "DB_URL": "postgres://db"},
			fake.Secrets(t, buildkiteOrg, buildkiteCluster))
	})

	t.Run("should wait out Buildkite's rate limit instead of failing", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `A sync makes one request per secret, and Buildkite allows each user a small
			number of requests a minute, so a sync of any size runs into the limit.`)

		// Setup
		proj, syncID, fake := setupBuildkite(t)
		secretmanager.CreateSecret(t, proj, "dev", "API_KEY", "value")
		fake.Fail(t, "POST", buildkiteSecrets, http.StatusTooManyRequests, fakenet.Times(1),
			fakenet.Body(`{"message":"You have exceeded your API rate limit.","scope":"rest_user","limit":50,"current":51,"reset":1}`))

		// Action
		got := syncBuildkite(t, proj, syncID)

		// Assert
		require.Equalf(t, "succeeded", got.status, "the sync failed: %s", got.message)
		require.Equal(t, 2, fake.Received(t, "POST", buildkiteSecrets))
		// A job that failed on the 429 and was retried lists the secrets again, so one listing proves the sync waited
		require.Equal(t, 1, fake.Received(t, "GET", buildkiteSecrets))
		require.Equal(t, map[string]string{"API_KEY": "value"}, fake.Secrets(t, buildkiteOrg, buildkiteCluster))
	})
}

func TestBuildkiteSecretSync_RemoveSecrets(t *testing.T) {
	t.Parallel()

	t.Run("should delete only the secrets the sync wrote", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj, syncID, fake := setupBuildkite(t)
		secretmanager.CreateSecret(t, proj, "dev", "API_KEY", "value")
		got := syncBuildkite(t, proj, syncID)
		require.Equalf(t, "succeeded", got.status, "the sync failed: %s", got.message)
		// Seeded after the sync, which would otherwise delete it as a secret Infisical no longer has
		fake.Seed(t, buildkite.WithCluster(buildkiteOrg, buildkiteCluster, "Default", buildkite.Secret{Key: "UNMANAGED", Value: "keep"}))

		// Action
		var res []byte
		whenIdle(t, "removing synced secrets", func(ctx context.Context) (int, []byte, error) {
			r, err := proj.Tenant().Admin.API.RemoveBuildkiteSecretSyncSecretsWithResponse(ctx, syncID)
			if err != nil {
				return 0, nil, err
			}
			res = r.Body
			return r.StatusCode(), r.Body, nil
		})

		// Assert
		fake.ExpectEvent[buildkite.SecretDeleted](t, func(e buildkite.SecretDeleted) bool {
			return e.Key == "API_KEY"
		})
		require.Equalf(t, map[string]string{"UNMANAGED": "keep"}, fake.Secrets(t, buildkiteOrg, buildkiteCluster),
			"removing synced secrets: %s", apierr.Body(res))
	})
}
