package imports_test

import (
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/fixture/secretmanager"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/stretchr/testify/require"
)

var (
	stagingRoot = secretmanager.Location{Env: "staging", Path: "/"}
	prodRoot    = secretmanager.Location{Env: "prod", Path: "/"}
)

// TODO: These tests should be moved in another session, it does not make sense to have them specifically for pinned_test

func TestPinnedImport_Create(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should create one pinned import that respects change policies and place the next import right after it", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj := fixture.NewProject(t, h.NewTenant(t), fixture.WithProjectType("secret-manager"))
		secretmanager.CreateSecret(t, proj, "staging", "KEY", "value")

		// Action
		pinned := createPinnedImport(t, proj, "dev", stagingRoot)
		direct := secretmanager.CreateImport(t, proj, "dev", prodRoot)

		// Assert
		require.Equal(t, []importRow{
			{ID: pinned, Env: "staging", Path: "/", Position: 1, Replication: true, Pinned: true},
			{ID: direct, Env: "prod", Path: "/", Position: 2, IgnoreChangePolicy: true},
		}, importRowsWithoutRun(listImports(t, proj, "dev", "/")))
	})

	t.Run("should refuse a pinned import when the actor cannot describe secrets at the source", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj := fixture.NewProject(t, h.NewTenant(t), fixture.WithProjectType("secret-manager"))
		proj.NewRole(t, "importer",
			fixture.Permission{Subject: "secret-imports", Action: []string{"read", "create", "edit", "delete"}},
			fixture.Permission{
				Subject:    "secrets",
				Action:     []string{"read"},
				Conditions: map[string]any{"environment": map[string]any{"$in": []string{"dev"}}},
			})
		importer := proj.NewMachineIdentity(t, fixture.WithRoles("importer"))

		// Action
		res := pinInto(t, importer, proj, "dev", prodRoot)

		// Assert
		require.Equal(t, http.StatusForbidden, res.StatusCode())
		require.Equal(t, "You are not allowed to describeSecret on secrets", res.JSON403.Message)
		require.Empty(t, listImports(t, proj, "dev", "/"))
	})
}

func TestPinnedImport_Update(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should serve the new source's secrets and none of the old one's when a pinned import is repointed", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		secretmanager.CreateSecret(t, proj, "staging", "STAGING_KEY", "stage-value")
		secretmanager.CreateSecret(t, proj, "prod", "PROD_KEY", "prod-value")
		importID := createPinnedImport(t, proj, "dev", stagingRoot)

		// Action
		res := repoint(t, tn.Admin, proj, "dev", importID, prodRoot)

		// Assert
		require.NotNilf(t, res.JSON200, "repointing returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
		requirePinnedImportSucceeded(t, proj, "dev", "/", importID)
		require.Equal(t, []importRow{{ID: importID, Env: "prod", Path: "/", Position: 1, Replication: true, Pinned: true}},
			importRowsWithoutRun(listImports(t, proj, "dev", "/")))
		require.Equal(t,
			[]importedGroup{{Env: "prod", Path: "/", Secrets: map[string]string{"PROD_KEY": "prod-value"}}},
			importedSecrets(t, tn.Admin, proj, "dev", "/"))
	})
}

func TestPinnedImport_Read(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should return the pinned secrets of a folder one and two direct imports away", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		secretmanager.CreateSecret(t, proj, "dev", "DEV_KEY", "dev-value")
		secretmanager.CreateFolder(t, proj, "staging", stagingApp.Path)
		secretmanager.CreateImport(t, proj, "staging", devRoot, secretmanager.IntoPath(stagingApp.Path), secretmanager.Replicated())
		secretmanager.CreateImport(t, proj, "staging", stagingApp)

		// Action
		secretmanager.CreateImport(t, proj, "prod", stagingRoot)

		// Assert
		require.Equal(t,
			[]importedGroup{{Env: "staging", Path: "/app", Secrets: map[string]string{"DEV_KEY": "dev-value"}}},
			importedSecrets(t, tn.Admin, proj, "staging", "/"))
		require.Equal(t,
			[]importedGroup{{Env: "staging", Path: "/", Secrets: map[string]string{"DEV_KEY": "dev-value"}}},
			importedSecrets(t, tn.Admin, proj, "prod", "/"))
	})
}

// pinInto asks for a pinned import of from in env's root folder as actor. The API takes the request through the
// isReplication flag of an import.
func pinInto(t *testing.T, actor *harness.Principal, proj *fixture.Project, env string, from secretmanager.Location) *api.CreateSecretImportResponse {
	t.Helper()
	body := api.CreateSecretImportJSONRequestBody{ProjectId: proj.ID, Environment: env, IsReplication: new(true)}
	body.Import.Environment = from.Env
	body.Import.Path = from.Path
	res, err := actor.API.CreateSecretImportWithResponse(t.Context(), body)
	require.NoError(t, err)
	return res
}

// createPinnedImport makes env's root folder pin from, as the tenant's admin. It returns the import's ID.
func createPinnedImport(t *testing.T, proj *fixture.Project, env string, from secretmanager.Location) string {
	t.Helper()
	res := pinInto(t, proj.Tenant().Admin, proj, env, from)
	require.NotNilf(t, res.JSON200, "pinning %s:%s into %s returned %d: %s",
		from.Env, from.Path, env, res.StatusCode(), apierr.Body(res.Body))
	importID := res.JSON200.SecretImport.Id.String()
	requirePinnedImportSucceeded(t, proj, env, "/", importID)
	return importID
}
