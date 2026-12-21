package imports_test

import (
	"testing"

	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/fixture/secretmanager"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/spec"
	"github.com/stretchr/testify/require"
)

const pinsMoveWithTheWrite = `A secret write moves the versions pinned imports hold in its own transaction, so
	the destination is read right after the write returns, with no wait. The job that
	reconciles pins starts seconds later and would hide a write that stopped doing it.`

func TestPinnedImport_SourceWrite(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should serve a secret created at the source as soon as the create returns", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, pinsMoveWithTheWrite)

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		secretmanager.CreateSecret(t, proj, "staging", "EXISTING", "existing-value")
		createPinnedImport(t, proj, "dev", stagingRoot)

		// Action
		secretmanager.CreateSecret(t, proj, "staging", "KEY", "value")

		// Assert
		require.Equal(t, map[string][]string{"EXISTING": {"existing-value"}, "KEY": {"value"}},
			importedValues(importedSecrets(t, tn.Admin, proj, "dev", "/")))
	})

	t.Run("should serve the new value of a secret updated at the source as soon as the update returns", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, pinsMoveWithTheWrite)

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		secretmanager.CreateSecret(t, proj, "staging", "KEY", "before")
		secretmanager.CreateSecret(t, proj, "staging", "KEPT", "kept-value")
		createPinnedImport(t, proj, "dev", stagingRoot)

		// Action
		secretmanager.UpdateSecret(t, proj, "staging", "KEY", "after")

		// Assert
		require.Equal(t, map[string][]string{"KEY": {"after"}, "KEPT": {"kept-value"}},
			importedValues(importedSecrets(t, tn.Admin, proj, "dev", "/")))
	})

	t.Run("should stop serving a secret deleted at the source as soon as the delete returns", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, pinsMoveWithTheWrite)

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		secretmanager.CreateSecret(t, proj, "staging", "KEY", "value")
		secretmanager.CreateSecret(t, proj, "staging", "KEPT", "kept-value")
		createPinnedImport(t, proj, "dev", stagingRoot)

		// Action
		secretmanager.DeleteSecret(t, proj, "staging", "KEY")

		// Assert
		require.Equal(t, map[string][]string{"KEPT": {"kept-value"}},
			importedValues(importedSecrets(t, tn.Admin, proj, "dev", "/")))
	})
}

func TestPinnedImport_ChainedSourceWrite(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should serve a secret created two pinned imports up, at once in the folder that pins its source and after a reconcile in the next", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `A create pins the new secret only in the imports that read its folder directly.
			The import one step further is pinned by the reconcile job, which records the run
			on that import.`)

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		createPinnedImport(t, proj, "staging", prodRoot)
		devImport := createPinnedImport(t, proj, "dev", stagingRoot)
		devRun := importRun(t, proj, "dev", "/", devImport)

		// Action
		secretmanager.CreateSecret(t, proj, "prod", "KEY", "value")

		// Assert
		require.Equal(t, map[string][]string{"KEY": {"value"}},
			importedValues(importedSecrets(t, tn.Admin, proj, "staging", "/")))
		waitReplicated(t, proj, "dev", "/", devImport, devRun)
		require.Equal(t, map[string][]string{"KEY": {"value"}},
			importedValues(importedSecrets(t, tn.Admin, proj, "dev", "/")))
	})

	t.Run("should serve the new value of a secret updated two pinned imports up as soon as the update returns", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, pinsMoveWithTheWrite)

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		secretmanager.CreateSecret(t, proj, "prod", "KEY", "before")
		secretmanager.CreateSecret(t, proj, "prod", "KEPT", "kept-value")
		createPinnedImport(t, proj, "staging", prodRoot)
		createPinnedImport(t, proj, "dev", stagingRoot)

		// Action
		secretmanager.UpdateSecret(t, proj, "prod", "KEY", "after")

		// Assert
		require.Equal(t, map[string][]string{"KEY": {"after"}, "KEPT": {"kept-value"}},
			importedValues(importedSecrets(t, tn.Admin, proj, "staging", "/")))
		require.Equal(t, map[string][]string{"KEY": {"after"}, "KEPT": {"kept-value"}},
			importedValues(importedSecrets(t, tn.Admin, proj, "dev", "/")))
	})

	t.Run("should stop serving a secret deleted two pinned imports up as soon as the delete returns", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, pinsMoveWithTheWrite)

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		secretmanager.CreateSecret(t, proj, "prod", "KEY", "value")
		secretmanager.CreateSecret(t, proj, "prod", "KEPT", "kept-value")
		createPinnedImport(t, proj, "staging", prodRoot)
		createPinnedImport(t, proj, "dev", stagingRoot)

		// Action
		secretmanager.DeleteSecret(t, proj, "prod", "KEY")

		// Assert
		require.Equal(t, map[string][]string{"KEPT": {"kept-value"}},
			importedValues(importedSecrets(t, tn.Admin, proj, "staging", "/")))
		require.Equal(t, map[string][]string{"KEPT": {"kept-value"}},
			importedValues(importedSecrets(t, tn.Admin, proj, "dev", "/")))
	})
}
