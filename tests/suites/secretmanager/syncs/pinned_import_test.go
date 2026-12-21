package syncs_test

import (
	"testing"

	"github.com/Infisical/infisical/tests/fakes/github"
	"github.com/Infisical/infisical/tests/fixture/secretmanager"
	"github.com/Infisical/infisical/tests/internal/spec"
	"github.com/stretchr/testify/require"
)

func TestSecretSync_PinnedImport(t *testing.T) {
	t.Parallel()

	stagingRoot := secretmanager.Location{Env: "staging", Path: "/"}
	devRoot := secretmanager.Location{Env: "dev", Path: "/"}

	t.Run("should push a secret created in the folder a pinned import reads when auto-sync is on", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj, conn, gh := setup(t)
		secretmanager.CreateImport(t, proj, "dev", stagingRoot, secretmanager.Replicated())
		s := newSync(t, proj, conn, repoScope("acme", "app"), autoSync(true))
		s.awaitTerminal(t)

		// Action
		secretmanager.CreateSecret(t, proj, "staging", "LATE_KEY", "late-value")

		// Assert
		gh.ExpectEvent[github.SecretCreated](t, created("LATE_KEY"), syncBudget)
		require.Equal(t, "late-value", gh.Repo(t, "acme/app").Secrets["LATE_KEY"].Value)
	})

	t.Run("should send the pinned version along with the folder's own secrets while a change policy holds the newer one", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `The import serves the versions it pinned until the change request for the
			newer ones is merged, so a sync that read the source folder would send "second".`)

		// Setup
		proj, conn, gh := setup(t)
		secretmanager.CreateSecret(t, proj, "staging", "PINNED_KEY", "first")
		secretmanager.CreateSecret(t, proj, "dev", "OWN_KEY", "own-value")
		secretmanager.CreateImport(t, proj, "dev", stagingRoot, secretmanager.Replicated())
		secretmanager.CreateApprovalPolicy(t, proj, devRoot, proj.Tenant().Admin)
		secretmanager.UpdateSecret(t, proj, "staging", "PINNED_KEY", "second")
		s := newSync(t, proj, conn, repoScope("acme", "app"))

		// Action
		s.trigger(t)

		// Assert
		got := gh.Repo(t, "acme/app").Secrets
		require.Equal(t, []string{"OWN_KEY", "PINNED_KEY"}, keysOf(got))
		require.Equal(t, "first", got["PINNED_KEY"].Value)
	})
}
