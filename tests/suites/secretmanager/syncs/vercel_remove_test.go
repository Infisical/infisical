package syncs_test

import (
	"testing"

	"github.com/Infisical/infisical/tests/fakes/vercel"
	"github.com/Infisical/infisical/tests/fixture/secretmanager"
	"github.com/stretchr/testify/require"
)

func TestVercelSecretSync_RemoveSecrets(t *testing.T) {
	t.Parallel()

	t.Run("should delete the variables of the keys Infisical holds and leave the rest", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj, conn, fake := setupVercel(t)
		fake.Seed(t, vercel.SeedEnv(vercelProject, vercel.Env{Key: "API_KEY", Value: "preview-value", Target: []string{"preview"}}))
		secretmanager.CreateSecret(t, proj, "dev", "API_KEY", "v")
		s := newVercelSync(t, proj, conn, vercelEnv("production"))
		s.trigger(t)
		fake.Seed(t, vercel.SeedEnv(vercelProject, vercel.Env{Key: "UNMANAGED", Value: "theirs", Target: []string{"production"}}))

		// Action
		got := s.removeSecrets(t)

		// Assert
		require.Equalf(t, "succeeded", got.status, "the remove failed: %s", got.message)
		require.Equal(t, map[string]string{"UNMANAGED": "theirs"}, vercelValues(t, fake, "production", ""))
		require.Equal(t, map[string]string{"API_KEY": "preview-value"}, vercelValues(t, fake, "preview", ""))
	})

	t.Run("should leave the other environments their value when removing secrets of a variable that covered several", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj, conn, fake := setupVercel(t)
		fake.Seed(t, vercel.SeedEnv(vercelProject, vercel.Env{Key: "API_KEY", Value: "shared", Target: []string{"production", "preview"}}))
		secretmanager.CreateSecret(t, proj, "dev", "API_KEY", "v")
		s := newVercelSync(t, proj, conn, vercelEnv("production"))
		s.trigger(t)

		// Action
		got := s.removeSecrets(t)

		// Assert
		require.Equalf(t, "succeeded", got.status, "the remove failed: %s", got.message)
		require.Empty(t, vercelValues(t, fake, "production", ""))
		require.Equal(t, map[string]string{"API_KEY": "shared"}, vercelValues(t, fake, "preview", ""))
	})

	t.Run("should delete the variables it wrote when the sync is deleted with its secrets", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj, conn, fake := setupVercel(t)
		secretmanager.CreateSecret(t, proj, "dev", "API_KEY", "v")
		s := newVercelSync(t, proj, conn, vercelEnv("production"))
		s.trigger(t)
		fake.Seed(t, vercel.SeedEnv(vercelProject, vercel.Env{Key: "UNMANAGED", Value: "theirs", Target: []string{"production"}}))

		// Action
		s.deleteRemovingSecrets(t)

		// Assert
		require.Equal(t, map[string]string{"UNMANAGED": "theirs"}, vercelValues(t, fake, "production", ""))
	})

	t.Run("should delete only its own team shared variables", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj, conn, fake := setupVercel(t)
		fake.Seed(t, vercel.SeedSharedEnv(ownedShared("API_KEY", "development-value", "development")))
		secretmanager.CreateSecret(t, proj, "dev", "API_KEY", "v")
		s := newVercelSync(t, proj, conn, vercelShared("production"))
		s.trigger(t)

		// Action
		got := s.removeSecrets(t)

		// Assert
		require.Equalf(t, "succeeded", got.status, "the remove failed: %s", got.message)
		require.Empty(t, sharedValues(t, fake, "production"))
		require.Equal(t, map[string]string{"API_KEY": "development-value"}, sharedValues(t, fake, "development"))
	})
}
