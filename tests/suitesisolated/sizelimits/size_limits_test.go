package sizelimits_test

import (
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/fixture/secretmanager"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/stretchr/testify/require"
)

func TestSecret_UpdateSizeLimits(t *testing.T) {
	h := harness.From(t)

	update := func(t *testing.T, tn *harness.Tenant, proj *fixture.Project, name, val string) (*api.UpdateSecretV4Response, error) {
		t.Helper()
		path := folderPath
		return tn.Admin.API.UpdateSecretV4WithResponse(t.Context(), name, api.UpdateSecretV4JSONRequestBody{
			ProjectId: proj.ID, Environment: "dev", SecretPath: &path, SecretValue: &val,
		})
	}

	t.Run("should refuse a value over the limit and keep the value, its versions and the folder's commits", func(t *testing.T) {
		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		secretmanager.CreateFolder(t, proj, "dev", folderPath)
		secretmanager.CreateSecret(t, proj, "dev", "TOKEN", "original", inFolder)
		before := stateOf(t, proj)

		// Action
		res, err := update(t, tn, proj, "TOKEN", value(valueMax+1))

		// Assert
		require.NoError(t, err)
		requireLimitExceeded(t, res.StatusCode(), res.Body, "The value of secret 'TOKEN' is 1001 bytes, over the 1000 bytes limit")
		require.Equal(t, "original", secretmanager.GetSecret(t, proj, "dev", "TOKEN", inFolder).Value)
		require.Equal(t, before, stateOf(t, proj))
	})

	t.Run("should refuse and roll back an update that grows a full folder, keeping the value, its versions and the folder's commits", func(t *testing.T) {
		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		secretmanager.CreateFolder(t, proj, "dev", folderPath)
		fillFolder(t, proj)
		before := stateOf(t, proj)

		// Action
		res, err := update(t, tn, proj, "FIT", value(fitBytes+1))

		// Assert
		require.NoError(t, err)
		requireLimitExceeded(t, res.StatusCode(), res.Body, folderLimitMessage)
		require.Len(t, secretmanager.GetSecret(t, proj, "dev", "FIT", inFolder).Value, fitBytes)
		require.Equal(t, before, stateOf(t, proj))
	})
}

func TestFolderCommit_RevertSizeLimits(t *testing.T) {
	h := harness.From(t)

	t.Run("should refuse reverting a delete into a full folder and leave the secret deleted and the folder as it was", func(t *testing.T) {
		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		secretmanager.CreateFolder(t, proj, "dev", folderPath)
		secretmanager.CreateSecret(t, proj, "dev", "RESTORE_ME", value(valueMax), inFolder)
		secretmanager.DeleteSecret(t, proj, "dev", "RESTORE_ME", inFolder)
		deleteCommit := stateOf(t, proj).Commits[0]
		fillFolder(t, proj)
		before := stateOf(t, proj)

		// Action
		res, err := tn.Admin.API.RevertFolderCommitWithResponse(t.Context(), deleteCommit,
			api.RevertFolderCommitJSONRequestBody{ProjectId: proj.ID})

		// Assert
		require.NoError(t, err)
		requireLimitExceeded(t, res.StatusCode(), res.Body, folderLimitMessage)
		path := folderPath
		got, err := tn.Admin.API.GetSecretByNameV4WithResponse(t.Context(), "RESTORE_ME", &api.GetSecretByNameV4Params{
			ProjectId: proj.ID, Environment: new("dev"), SecretPath: &path,
		})
		require.NoError(t, err)
		require.Equal(t, http.StatusNotFound, got.StatusCode())
		require.Equal(t, before, stateOf(t, proj))
	})
}
