package syncs_test

import (
	"testing"

	"github.com/Infisical/infisical/tests/fakes/vercel"
	"github.com/Infisical/infisical/tests/fixture/secretmanager"
	"github.com/Infisical/infisical/tests/internal/spec"
	"github.com/stretchr/testify/require"
)

func TestVercelSecretSync_KnownIssues(t *testing.T) {
	t.Parallel()

	t.Run("should keep the preview variables every branch shares when removing a branch sync's secrets", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `A branch sync writes and prunes only its branch's records, but removing its
			secrets also deletes the record every branch shares.`)

		// Setup
		proj, conn, fake := setupVercel(t)
		fake.Seed(t, vercel.SeedEnv(vercelProject, vercel.Env{Key: "API_KEY", Value: "every-branch", Target: []string{"preview"}}))
		secretmanager.CreateSecret(t, proj, "dev", "API_KEY", "staging-value")
		s := newVercelSync(t, proj, conn, vercelPreview("staging"))
		s.trigger(t)

		// Action
		got := s.removeSecrets(t)

		// Assert
		require.Equalf(t, "succeeded", got.status, "the remove failed: %s", got.message)
		require.Empty(t, vercelValues(t, fake, "preview", "staging"))
		require.Equal(t, map[string]string{"API_KEY": "every-branch"}, vercelValues(t, fake, "preview", ""))
	})

	t.Run("should keep a sensitive variable's value in Vercel when the first sync imports from it", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `Vercel never returns a sensitive value, so the import reads it as empty, stores
			that in Infisical, and the sync then writes the empty value over the real one.`)

		// Setup
		proj, conn, fake := setupVercel(t)
		fake.Seed(t, vercel.SeedEnv(vercelProject, vercel.Env{Key: "API_KEY", Value: "real-value", Type: "sensitive", Target: []string{"production"}}))
		s := newVercelSync(t, proj, conn, vercelEnv("production"), initialSync("import-prioritize-source"))

		// Action
		s.trigger(t)

		// Assert
		require.Equal(t, map[string]string{"API_KEY": "real-value"}, vercelValues(t, fake, "production", ""))
	})
}
