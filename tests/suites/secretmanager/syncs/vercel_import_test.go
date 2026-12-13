package syncs_test

import (
	"testing"

	"github.com/Infisical/infisical/tests/fakes/vercel"
	"github.com/Infisical/infisical/tests/fixture/secretmanager"
	"github.com/Infisical/infisical/tests/internal/spec"
	"github.com/stretchr/testify/require"
)

func TestVercelSecretSync_InitialSync(t *testing.T) {
	t.Parallel()

	t.Run("should import the environment's variables Infisical lacks and keep Infisical's value on a conflict when the source wins", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `Vercel lists an encrypted value as ciphertext and returns the plaintext only when
			one variable is read by id, so an import that trusted the list would store
			ciphertext.`)

		// Setup
		proj, conn, fake := setupVercel(t)
		fake.Seed(t, vercel.SeedEnv(vercelProject,
			vercel.Env{Key: "ONLY_IN_VERCEL", Value: "from-vercel", Target: []string{"production"}},
			vercel.Env{Key: "IN_BOTH", Value: "from-vercel", Target: []string{"production"}},
			vercel.Env{Key: "PREVIEW_ONLY", Value: "from-vercel", Target: []string{"preview"}},
		))
		secretmanager.CreateSecret(t, proj, "dev", "IN_BOTH", "from-infisical")
		s := newVercelSync(t, proj, conn, vercelEnv("production"), initialSync("import-prioritize-source"))

		// Action
		s.trigger(t)

		// Assert
		want := map[string]string{"ONLY_IN_VERCEL": "from-vercel", "IN_BOTH": "from-infisical"}
		require.Equal(t, want, secretsAt(t, proj, "/"))
		require.Equal(t, want, vercelValues(t, fake, "production", ""))
	})

	t.Run("should import the environment's variables and take Vercel's value on a conflict when the destination wins", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj, conn, fake := setupVercel(t)
		fake.Seed(t, vercel.SeedEnv(vercelProject,
			vercel.Env{Key: "ONLY_IN_VERCEL", Value: "from-vercel", Target: []string{"production"}},
			vercel.Env{Key: "IN_BOTH", Value: "from-vercel", Target: []string{"production"}},
		))
		secretmanager.CreateSecret(t, proj, "dev", "IN_BOTH", "from-infisical")
		s := newVercelSync(t, proj, conn, vercelEnv("production"), initialSync("import-prioritize-destination"))

		// Action
		s.trigger(t)

		// Assert
		want := map[string]string{"ONLY_IN_VERCEL": "from-vercel", "IN_BOTH": "from-vercel"}
		require.Equal(t, want, secretsAt(t, proj, "/"))
		require.Equal(t, want, vercelValues(t, fake, "production", ""))
	})

	t.Run("should import only the variables matching the key schema, without its prefix", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj, conn, fake := setupVercel(t)
		fake.Seed(t, vercel.SeedEnv(vercelProject,
			vercel.Env{Key: "APP_DB_URL", Value: "postgres://db", Target: []string{"production"}},
			vercel.Env{Key: "OTHER_TEAM_KEY", Value: "theirs", Target: []string{"production"}},
		))
		s := newVercelSync(t, proj, conn, vercelEnv("production"), keySchema("APP_{{secretKey}}"), initialSync("import-prioritize-source"))

		// Action
		s.trigger(t)

		// Assert
		require.Equal(t, map[string]string{"DB_URL": "postgres://db"}, secretsAt(t, proj, "/"))
		require.Equal(t, map[string]string{"APP_DB_URL": "postgres://db", "OTHER_TEAM_KEY": "theirs"}, vercelValues(t, fake, "production", ""))
	})

	t.Run("should import the branch's own preview variables and not another branch's", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj, conn, fake := setupVercel(t)
		fake.Seed(t, vercel.SeedEnv(vercelProject,
			vercel.Env{Key: "STAGING_KEY", Value: "staging-value", Target: []string{"preview"}, GitBranch: "staging"},
			vercel.Env{Key: "FEATURE_KEY", Value: "feature-value", Target: []string{"preview"}, GitBranch: "feature"},
		))
		s := newVercelSync(t, proj, conn, vercelPreview("staging"), initialSync("import-prioritize-source"))

		// Action
		s.trigger(t)

		// Assert
		require.Equal(t, map[string]string{"STAGING_KEY": "staging-value"}, secretsAt(t, proj, "/"))
	})

	t.Run("should import a custom environment's variables and not production's", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj, conn, fake := setupVercel(t)
		fake.Seed(t, vercel.SeedEnv(vercelProject,
			vercel.Env{Key: "STAGING_KEY", Value: "staging-value", CustomEnvironmentIDs: []string{"env_staging"}},
			vercel.Env{Key: "PRODUCTION_KEY", Value: "production-value", Target: []string{"production"}},
		))
		s := newVercelSync(t, proj, conn, vercelEnv("env_staging"), initialSync("import-prioritize-source"))

		// Action
		s.trigger(t)

		// Assert
		require.Equal(t, map[string]string{"STAGING_KEY": "staging-value"}, secretsAt(t, proj, "/"))
	})
}

func TestVercelSecretSync_ImportSecrets(t *testing.T) {
	t.Parallel()

	t.Run("should import into Infisical without writing to Vercel", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj, conn, fake := setupVercel(t)
		fake.Seed(t, vercel.SeedEnv(vercelProject,
			vercel.Env{Key: "IN_BOTH", Value: "from-vercel", Target: []string{"production"}},
			vercel.Env{Key: "PLAIN", Value: "plain-value", Type: "plain", Target: []string{"production"}},
		))
		secretmanager.CreateSecret(t, proj, "dev", "IN_BOTH", "from-infisical")
		secretmanager.CreateSecret(t, proj, "dev", "ONLY_IN_INFISICAL", "v")
		s := newVercelSync(t, proj, conn, vercelEnv("production"))

		// Action
		got := s.importSecrets(t, "prioritize-destination")

		// Assert
		require.Equalf(t, "succeeded", got.status, "the import failed: %s", got.message)
		require.Equal(t, map[string]string{"IN_BOTH": "from-vercel", "PLAIN": "plain-value", "ONLY_IN_INFISICAL": "v"}, secretsAt(t, proj, "/"))
		require.Equal(t, map[string]string{"IN_BOTH": "from-vercel", "PLAIN": "plain-value"}, vercelValues(t, fake, "production", ""))
	})

	t.Run("should import only the team shared variables the sync owns", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj, conn, fake := setupVercel(t)
		fake.Seed(t, vercel.SeedSharedEnv(
			ownedShared("OWNED", "owned-value", "production"),
			vercel.SharedEnv{Key: "OTHER_PROJECTS", Value: "theirs", Target: []string{"production"}, ProjectID: []string{"prj_other"}},
			ownedShared("OTHER_TARGETS", "theirs", "preview"),
		))
		s := newVercelSync(t, proj, conn, vercelShared("production"))

		// Action
		got := s.importSecrets(t, "prioritize-source")

		// Assert
		require.Equalf(t, "succeeded", got.status, "the import failed: %s", got.message)
		require.Equal(t, map[string]string{"OWNED": "owned-value"}, secretsAt(t, proj, "/"))
	})
}
