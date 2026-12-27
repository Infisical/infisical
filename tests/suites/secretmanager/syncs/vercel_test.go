package syncs_test

import (
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/fakes/vercel"
	"github.com/Infisical/infisical/tests/fixture/secretmanager"
	"github.com/Infisical/infisical/tests/infra/fakenet"
	"github.com/Infisical/infisical/tests/internal/spec"
	"github.com/stretchr/testify/require"
)

// The sync checks names against Vercel's rule itself and reports this, naming the secret.
const vercelInvalidKeyMessage = "Vercel environment variable names can only contain letters, digits, and underscores, and can't start with a digit."

func TestVercelSecretSync_Keys(t *testing.T) {
	t.Parallel()

	for _, key := range []string{"1API_KEY", "API-KEY"} {
		t.Run("should fail without writing anything when Vercel would refuse the name "+key, func(t *testing.T) {
			t.Parallel()
			spec.Why(t, `Vercel refuses a name that breaks its rule. The sync checks every name before
				its first write, so one bad name cannot leave the others half applied, and the
				failure names the secret to rename.`)

			// Setup
			proj, conn, fake := setupVercel(t)
			secretmanager.CreateSecret(t, proj, "dev", "GOOD", "value")
			secretmanager.CreateSecret(t, proj, "dev", key, "value")
			s := newVercelSync(t, proj, conn, vercelEnv("production"))

			// Action
			got := s.triggerExpectingFailure(t)

			// Assert
			require.Equal(t, "failed", got.status)
			require.Contains(t, got.message, vercelInvalidKeyMessage)
			require.Contains(t, got.message, key)
			require.Zero(t, fake.Received(t, "POST", "/v10/projects/"+vercelProject+"/env"))
			require.Empty(t, fake.Envs(t, vercelProject))
		})
	}

	t.Run("should fail without writing anything when the key schema produces a name Vercel would refuse", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj, conn, fake := setupVercel(t)
		secretmanager.CreateSecret(t, proj, "dev", "API_KEY", "value")
		s := newVercelSync(t, proj, conn, vercelEnv("production"), keySchema("app-{{secretKey}}"))

		// Action
		got := s.triggerExpectingFailure(t)

		// Assert
		require.Equal(t, "failed", got.status)
		require.Contains(t, got.message, vercelInvalidKeyMessage)
		require.Contains(t, got.message, "app-API_KEY")
		require.Empty(t, fake.Envs(t, vercelProject))
	})

	t.Run("should create an encrypted variable for the sync's environment when Vercel accepts the name", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj, conn, fake := setupVercel(t)
		secretmanager.CreateSecret(t, proj, "dev", "API_KEY", "value")
		s := newVercelSync(t, proj, conn, vercelEnv("production"))

		// Action
		s.trigger(t)

		// Assert
		envs := fake.Envs(t, vercelProject)
		require.Len(t, envs, 1)
		require.Equal(t, vercel.Env{Key: "API_KEY", Value: "value", Type: "encrypted", Target: []string{"production"}},
			vercel.Env{Key: envs[0].Key, Value: envs[0].Value, Type: envs[0].Type, Target: envs[0].Target})
	})
}

func TestVercelSecretSync_Environments(t *testing.T) {
	t.Parallel()

	t.Run("should write the sync's environment only and leave the same keys in other environments alone", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj, conn, fake := setupVercel(t)
		fake.Seed(t, vercel.SeedEnv(vercelProject,
			vercel.Env{Key: "API_KEY", Value: "preview-value", Target: []string{"preview"}},
			vercel.Env{Key: "API_KEY", Value: "development-value", Target: []string{"development"}},
		))
		secretmanager.CreateSecret(t, proj, "dev", "API_KEY", "production-value")
		secretmanager.CreateSecret(t, proj, "dev", "DB_URL", "postgres://db")
		s := newVercelSync(t, proj, conn, vercelEnv("production"))

		// Action
		s.trigger(t)

		// Assert
		require.Equal(t, map[string]string{"API_KEY": "production-value", "DB_URL": "postgres://db"}, vercelValues(t, fake, "production", ""))
		require.Equal(t, map[string]string{"API_KEY": "preview-value"}, vercelValues(t, fake, "preview", ""))
		require.Equal(t, map[string]string{"API_KEY": "development-value"}, vercelValues(t, fake, "development", ""))
	})

	t.Run("should write the branch's own preview variables and leave the ones every branch shares alone when a branch is set", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `Vercel keeps a branch's preview variable apart from the one every branch shares,
			and a deployment of the branch reads its own first. The sync writes only the
			branch's, and the shared one is not its to update or delete.`)

		// Setup
		proj, conn, fake := setupVercel(t)
		fake.Seed(t, vercel.SeedEnv(vercelProject,
			vercel.Env{Key: "API_KEY", Value: "every-branch", Target: []string{"preview"}},
			vercel.Env{Key: "UNMANAGED", Value: "every-branch", Target: []string{"preview"}},
		))
		secretmanager.CreateSecret(t, proj, "dev", "API_KEY", "staging-value")
		s := newVercelSync(t, proj, conn, vercelPreview("staging"))

		// Action
		s.trigger(t)

		// Assert
		require.Equal(t, map[string]string{"API_KEY": "staging-value"}, vercelValues(t, fake, "preview", "staging"))
		require.Equal(t, map[string]string{"API_KEY": "every-branch", "UNMANAGED": "every-branch"}, vercelValues(t, fake, "preview", ""))
	})

	t.Run("should update and delete the branch's own preview variables and leave another branch's alone", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj, conn, fake := setupVercel(t)
		fake.Seed(t, vercel.SeedEnv(vercelProject,
			vercel.Env{Key: "API_KEY", Value: "old", Target: []string{"preview"}, GitBranch: "staging"},
			vercel.Env{Key: "STALE", Value: "old", Target: []string{"preview"}, GitBranch: "staging"},
			vercel.Env{Key: "API_KEY", Value: "feature-value", Target: []string{"preview"}, GitBranch: "feature"},
			vercel.Env{Key: "STALE", Value: "feature-value", Target: []string{"preview"}, GitBranch: "feature"},
		))
		secretmanager.CreateSecret(t, proj, "dev", "API_KEY", "new")
		s := newVercelSync(t, proj, conn, vercelPreview("staging"))

		// Action
		s.trigger(t)

		// Assert
		require.Equal(t, map[string]string{"API_KEY": "new"}, vercelValues(t, fake, "preview", "staging"))
		require.Equal(t, map[string]string{"API_KEY": "feature-value", "STALE": "feature-value"}, vercelValues(t, fake, "preview", "feature"))
	})

	t.Run("should write the preview variables every branch shares and leave each branch's own alone when no branch is set", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj, conn, fake := setupVercel(t)
		fake.Seed(t, vercel.SeedEnv(vercelProject,
			vercel.Env{Key: "API_KEY", Value: "staging-value", Target: []string{"preview"}, GitBranch: "staging"},
			vercel.Env{Key: "STAGING_ONLY", Value: "staging-value", Target: []string{"preview"}, GitBranch: "staging"},
		))
		secretmanager.CreateSecret(t, proj, "dev", "API_KEY", "every-branch")
		s := newVercelSync(t, proj, conn, vercelEnv("preview"))

		// Action
		s.trigger(t)

		// Assert
		require.Equal(t, map[string]string{"API_KEY": "every-branch"}, vercelValues(t, fake, "preview", ""))
		require.Equal(t, map[string]string{"API_KEY": "staging-value", "STAGING_ONLY": "staging-value"}, vercelValues(t, fake, "preview", "staging"))
	})

	t.Run("should write a custom environment by its id, in place, and delete only that environment's stale variables", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `A custom environment is addressed through customEnvironmentIds rather than target,
			so a sync that matched records on target alone would see none of its own.`)

		// Setup
		proj, conn, fake := setupVercel(t)
		fake.Seed(t, vercel.SeedEnv(vercelProject,
			vercel.Env{ID: "env_custom", Key: "API_KEY", Value: "old", CustomEnvironmentIDs: []string{"env_staging"}},
			vercel.Env{Key: "STALE", Value: "old", CustomEnvironmentIDs: []string{"env_staging"}},
			vercel.Env{Key: "API_KEY", Value: "production-value", Target: []string{"production"}},
			vercel.Env{Key: "STALE", Value: "production-value", Target: []string{"production"}},
		))
		secretmanager.CreateSecret(t, proj, "dev", "API_KEY", "new")
		s := newVercelSync(t, proj, conn, vercelEnv("env_staging"))

		// Action
		s.trigger(t)

		// Assert
		require.Equal(t, map[string]string{"API_KEY": "new"}, vercelValues(t, fake, "env_staging", ""))
		require.Equal(t, "env_custom", vercelRecord(t, fake, "env_staging", "", "API_KEY").ID)
		require.Equal(t, map[string]string{"API_KEY": "production-value", "STALE": "production-value"}, vercelValues(t, fake, "production", ""))
	})

	t.Run("should delete only its own environment's variables when two syncs write different environments of one project", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj, conn, fake := setupVercel(t)
		secretmanager.CreateSecret(t, proj, "dev", "DEV_ONLY", "dev")
		secretmanager.CreateSecret(t, proj, "staging", "STAGING_ONLY", "staging")
		production := newVercelSync(t, proj, conn, vercelEnv("production"))
		preview := newVercelSync(t, proj, conn, vercelEnv("preview"), fromEnv("staging"))
		production.trigger(t)
		preview.trigger(t)

		// Action
		production.trigger(t)

		// Assert
		require.Equal(t, map[string]string{"DEV_ONLY": "dev"}, vercelValues(t, fake, "production", ""))
		require.Equal(t, map[string]string{"STAGING_ONLY": "staging"}, vercelValues(t, fake, "preview", ""))
	})

	t.Run("should hold one record per key after syncing twice", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj, conn, fake := setupVercel(t)
		secretmanager.CreateSecret(t, proj, "dev", "A", "1")
		secretmanager.CreateSecret(t, proj, "dev", "B", "2")
		s := newVercelSync(t, proj, conn, vercelPreview("staging"))
		s.trigger(t)
		secretmanager.UpdateSecret(t, proj, "dev", "A", "1-updated")

		// Action
		s.trigger(t)

		// Assert
		require.Len(t, fake.Envs(t, vercelProject), 2)
		require.Equal(t, map[string]string{"A": "1-updated", "B": "2"}, vercelValues(t, fake, "preview", "staging"))
	})
}

func TestVercelSecretSync_Types(t *testing.T) {
	t.Parallel()

	t.Run("should store every variable as sensitive when the sync marks secrets sensitive", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj, conn, fake := setupVercel(t)
		secretmanager.CreateSecret(t, proj, "dev", "API_KEY", "value")
		s := newVercelSync(t, proj, conn, vercelEnv("production").sensitive())

		// Action
		s.trigger(t)

		// Assert
		got := vercelRecord(t, fake, "production", "", "API_KEY")
		require.Equal(t, "sensitive", got.Type)
		require.Equal(t, "value", got.Value)
	})

	t.Run("should make an existing variable sensitive when the sync marks secrets sensitive", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj, conn, fake := setupVercel(t)
		fake.Seed(t, vercel.SeedEnv(vercelProject, vercel.Env{Key: "API_KEY", Value: "old", Target: []string{"production"}}))
		secretmanager.CreateSecret(t, proj, "dev", "API_KEY", "new")
		s := newVercelSync(t, proj, conn, vercelEnv("production").sensitive())

		// Action
		s.trigger(t)

		// Assert
		got := vercelRecord(t, fake, "production", "", "API_KEY")
		require.Equal(t, vercel.Env{Type: "sensitive", Value: "new"}, vercel.Env{Type: got.Type, Value: got.Value})
	})

	t.Run("should keep a plain variable plain, with its comment, when updating its value", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `Vercel's upsert writes the type it is sent and clears a comment it is not sent,
			so the sync sends back what the record already has.`)

		// Setup
		proj, conn, fake := setupVercel(t)
		fake.Seed(t, vercel.SeedEnv(vercelProject, vercel.Env{
			ID: "env_plain", Key: "PUBLIC_URL", Value: "https://old.test", Type: "plain", Target: []string{"production"}, Comment: "set by the web team",
		}))
		secretmanager.CreateSecret(t, proj, "dev", "PUBLIC_URL", "https://new.test")
		s := newVercelSync(t, proj, conn, vercelEnv("production"))

		// Action
		s.trigger(t)

		// Assert
		got := vercelRecord(t, fake, "production", "", "PUBLIC_URL")
		require.Equal(t, vercel.Env{ID: "env_plain", Value: "https://new.test", Type: "plain", Comment: "set by the web team"},
			vercel.Env{ID: got.ID, Value: got.Value, Type: got.Type, Comment: got.Comment})
	})

	t.Run("should store a sensitive variable as encrypted once the sync stops marking secrets sensitive", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj, conn, fake := setupVercel(t)
		secretmanager.CreateSecret(t, proj, "dev", "API_KEY", "value")
		s := newVercelSync(t, proj, conn, vercelEnv("production").sensitive())
		s.trigger(t)
		status, body := s.update(t, map[string]any{"destinationConfig": vercelEnv("production")})
		require.Equalf(t, http.StatusOK, status, "turning sensitive off: %s", body)

		// Action
		s.trigger(t)

		// Assert
		got := vercelRecord(t, fake, "production", "", "API_KEY")
		require.Equal(t, vercel.Env{Type: "encrypted", Value: "value"}, vercel.Env{Type: got.Type, Value: got.Value})
	})

	t.Run("should refuse and create nothing when a sync marks secrets sensitive for the development environment", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj, conn, _ := setupVercel(t)

		// Action
		status, body := createVercelSync(t, proj, conn, vercelEnv("development").sensitive())

		// Assert
		require.Equal(t, http.StatusUnprocessableEntity, status)
		require.Contains(t, message(body), "Marking secrets as sensitive in Vercel is not supported for development environments.")
		require.Zero(t, vercelSyncCount(t, proj))
	})
}

func TestVercelSecretSync_Failures(t *testing.T) {
	t.Parallel()

	t.Run("should retry a write Vercel refuses while another update to the project is in progress", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `Vercel locks a project's variables while it applies a write and refuses a
			concurrent one with envs_ongoing_update, which clears once the first write ends.`)

		// Setup
		proj, conn, fake := setupVercel(t)
		fake.Fail(t, "POST", "/v10/projects/"+vercelProject+"/env", http.StatusBadRequest, fakenet.Times(1),
			fakenet.Body(`{"error":{"code":"envs_ongoing_update","message":"Another update is in progress"}}`))
		secretmanager.CreateSecret(t, proj, "dev", "API_KEY", "value")
		s := newVercelSync(t, proj, conn, vercelEnv("production"))

		// Action
		s.trigger(t)

		// Assert
		require.Equal(t, map[string]string{"API_KEY": "value"}, vercelValues(t, fake, "production", ""))
		require.Equal(t, 2, fake.Received(t, "POST", "/v10/projects/"+vercelProject+"/env"))
	})

	t.Run("should fail with Vercel's message, without retrying, when Vercel refuses the variables as too large", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj, conn, fake := setupVercel(t)
		fake.Fail(t, "POST", "/v10/projects/"+vercelProject+"/env", http.StatusBadRequest,
			fakenet.Body(`{"error":{"code":"envs_size_too_large","message":"The total size of your Environment Variables exceeds 64KB."}}`))
		secretmanager.CreateSecret(t, proj, "dev", "API_KEY", "value")
		s := newVercelSync(t, proj, conn, vercelEnv("production"))

		// Action
		got := s.triggerExpectingFailure(t)

		// Assert
		require.Equal(t, "failed", got.status)
		require.Contains(t, got.message, "The total size of your Environment Variables exceeds 64KB.")
		require.Equal(t, 1, fake.Received(t, "POST", "/v10/projects/"+vercelProject+"/env"))
		require.Empty(t, fake.Envs(t, vercelProject))
	})
}
