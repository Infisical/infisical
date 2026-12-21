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

	t.Run("should create one pinned import that respects change policies, with no reserved import beside it", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj := fixture.NewProject(t, h.NewTenant(t), fixture.WithProjectType("secret-manager"))
		secretmanager.CreateSecret(t, proj, "staging", "KEY", "value")

		// Action
		importID := createPinnedImport(t, proj, "dev", stagingRoot)

		// Assert
		requirePinnedImportSucceeded(t, proj, "dev", "/", importID)
		require.Equal(t, []importRow{{ID: importID, Env: "staging", Path: "/", Position: 1, Replication: true, Pinned: true}},
			importRowsWithoutRun(listImports(t, proj, "dev", "/")))
	})

	t.Run("should mark a direct import as ignoring change policies", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj := fixture.NewProject(t, h.NewTenant(t), fixture.WithProjectType("secret-manager"))

		// Action
		importID := secretmanager.CreateImport(t, proj, "dev", stagingRoot)

		// Assert
		require.Equal(t, []importRow{{ID: importID, Env: "staging", Path: "/", Position: 1, IgnoreChangePolicy: true}},
			listImports(t, proj, "dev", "/"))
	})

	t.Run("should place the next import at the position right after a pinned import", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj := fixture.NewProject(t, h.NewTenant(t), fixture.WithProjectType("secret-manager"))
		pinned := createPinnedImport(t, proj, "dev", stagingRoot)

		// Action
		direct := secretmanager.CreateImport(t, proj, "dev", prodRoot)

		// Assert
		rows := listImports(t, proj, "dev", "/")
		require.Equal(t, []string{pinned, direct}, importIDs(rows))
		require.Equal(t, []int{1, 2}, positions(rows))
	})

	t.Run("should refuse a second pinned import of the same source into a folder", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		first := createPinnedImport(t, proj, "dev", stagingRoot)

		// Action
		res := pinInto(t, tn.Admin, proj, "dev", stagingRoot)

		// Assert
		require.Equalf(t, http.StatusConflict, res.StatusCode(), "pinning again returned %s", apierr.Body(res.Body))
		require.Equal(t, "Folder '/' already replicates secrets from '/' in environment 'staging'. "+
			"Use the existing import instead of adding another.", apierr.Message(res.Body))
		require.Equal(t, []string{first}, importIDs(listImports(t, proj, "dev", "/")))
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

	t.Run("should repoint a pinned import to another source", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		importID := createPinnedImport(t, proj, "dev", stagingRoot)

		// Action
		res := repoint(t, tn.Admin, proj, "dev", importID, prodRoot)

		// Assert
		require.NotNilf(t, res.JSON200, "repointing returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
		require.Equal(t, "prod", res.JSON200.SecretImport.ImportEnv.Slug)
		requirePinnedImportSucceeded(t, proj, "dev", "/", importID)
		require.Equal(t, []importRow{{ID: importID, Env: "prod", Path: "/", Position: 1, Replication: true, Pinned: true}},
			importRowsWithoutRun(listImports(t, proj, "dev", "/")))
	})

	t.Run("should move a pinned import to a new position and shift the others", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		secretmanager.CreateFolder(t, proj, "prod", "/extra")
		ids := []string{
			createPinnedImport(t, proj, "dev", stagingRoot),
			secretmanager.CreateImport(t, proj, "dev", prodRoot),
			secretmanager.CreateImport(t, proj, "dev", secretmanager.Location{Env: "prod", Path: "/extra"}),
		}
		body := api.UpdateSecretImportJSONRequestBody{ProjectId: proj.ID, Environment: "dev"}
		body.Import.Position = new(float32(3))

		// Action
		res, err := tn.Admin.API.UpdateSecretImportWithResponse(t.Context(), ids[0], body)

		// Assert
		require.NoError(t, err)
		require.NotNilf(t, res.JSON200, "moving returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
		require.Equal(t, float32(3), res.JSON200.SecretImport.Position)
		rows := listImports(t, proj, "dev", "/")
		require.Equal(t, []string{ids[1], ids[2], ids[0]}, importIDs(rows))
		require.Equal(t, []int{1, 2, 3}, positions(rows))
	})

	t.Run("should refuse a position outside the folder's imports", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		pinned := createPinnedImport(t, proj, "dev", stagingRoot)
		direct := secretmanager.CreateImport(t, proj, "dev", prodRoot)
		body := api.UpdateSecretImportJSONRequestBody{ProjectId: proj.ID, Environment: "dev"}
		body.Import.Position = new(float32(9))

		// Action
		res, err := tn.Admin.API.UpdateSecretImportWithResponse(t.Context(), pinned, body)

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusBadRequest, res.StatusCode(), "moving returned %s", apierr.Body(res.Body))
		require.Equal(t, "Position '9' is not valid. Use a whole number between 1 and 2.", res.JSON400.Message)
		rows := listImports(t, proj, "dev", "/")
		require.Equal(t, []string{pinned, direct}, importIDs(rows))
		require.Equal(t, []int{1, 2}, positions(rows))
	})

	t.Run("should refuse repointing a pinned import onto a source the folder already pins", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		fromStaging := createPinnedImport(t, proj, "dev", stagingRoot)
		fromProd := createPinnedImport(t, proj, "dev", prodRoot)

		// Action
		res := repoint(t, tn.Admin, proj, "dev", fromProd, stagingRoot)

		// Assert
		require.Equalf(t, http.StatusConflict, res.StatusCode(), "repointing returned %s", apierr.Body(res.Body))
		require.Equal(t, []importRow{
			{ID: fromStaging, Env: "staging", Path: "/", Position: 1, Replication: true, Pinned: true},
			{ID: fromProd, Env: "prod", Path: "/", Position: 2, Replication: true, Pinned: true},
		}, importRowsWithoutRun(listImports(t, proj, "dev", "/")))
	})
}

func TestPinnedImport_Delete(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should remove a pinned import and close the gap in positions", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		secretmanager.CreateFolder(t, proj, "prod", "/extra")
		ids := []string{
			secretmanager.CreateImport(t, proj, "dev", prodRoot),
			createPinnedImport(t, proj, "dev", stagingRoot),
			secretmanager.CreateImport(t, proj, "dev", secretmanager.Location{Env: "prod", Path: "/extra"}),
		}

		// Action
		res, err := tn.Admin.API.DeleteSecretImportWithResponse(t.Context(), ids[1],
			api.DeleteSecretImportJSONRequestBody{ProjectId: proj.ID, Environment: "dev"})

		// Assert
		require.NoError(t, err)
		require.NotNilf(t, res.JSON200, "deleting returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
		require.Equal(t, "staging", res.JSON200.SecretImport.ImportEnv.Slug)
		rows := listImports(t, proj, "dev", "/")
		require.Equal(t, []string{ids[0], ids[2]}, importIDs(rows))
		require.Equal(t, []int{1, 2}, positions(rows))
	})
}

func TestPinnedImport_Resync(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should resync an import that pins secret versions", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		secretmanager.CreateSecret(t, proj, "staging", "KEY", "value")
		importID := createPinnedImport(t, proj, "dev", stagingRoot)
		created := importRun(t, proj, "dev", "/", importID)

		// Action
		res := resync(t, tn.Admin, proj, "dev", importID)

		// Assert
		require.NotNilf(t, res.JSON200, "resyncing returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
		require.Equal(t, "replication started", res.JSON200.Message)
		waitReplicated(t, proj, "dev", "/", importID, created)
		require.Equal(t, map[string][]string{"KEY": {"value"}}, importedValues(importedSecrets(t, tn.Admin, proj, "dev", "/")))
		require.Equal(t, []importRow{{ID: importID, Env: "staging", Path: "/", Position: 1, Replication: true, Pinned: true}},
			importRowsWithoutRun(listImports(t, proj, "dev", "/")))
	})
}

func TestPinnedImport_Read(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should return the secrets of a direct import in the source folder along with the pinned ones", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		secretmanager.CreateSecret(t, proj, "staging", "STAGING_KEY", "stage-value")
		secretmanager.CreateSecret(t, proj, "prod", "PROD_KEY", "prod-value")
		secretmanager.CreateImport(t, proj, "staging", prodRoot)

		// Action
		createPinnedImport(t, proj, "dev", stagingRoot)

		// Assert
		require.Equal(t, "stage-value", secretmanager.GetSecret(t, proj, "dev", "STAGING_KEY").Value)
		require.Equal(t, "prod-value", secretmanager.GetSecret(t, proj, "dev", "PROD_KEY").Value)
		require.Equal(t,
			[]importedGroup{{Env: "staging", Path: "/", Secrets: map[string]string{"STAGING_KEY": "stage-value", "PROD_KEY": "prod-value"}}},
			importedSecrets(t, tn.Admin, proj, "dev", "/"))
	})

	t.Run("should return the pinned secrets of a folder that is imported directly", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		secretmanager.CreateSecret(t, proj, "dev", "DEV_KEY", "dev-value")
		createPinnedImport(t, proj, "staging", devRoot)

		// Action
		secretmanager.CreateImport(t, proj, "prod", stagingRoot)

		// Assert
		require.Equal(t,
			[]importedGroup{{Env: "staging", Path: "/", Secrets: map[string]string{"DEV_KEY": "dev-value"}}},
			importedSecrets(t, tn.Admin, proj, "prod", "/"))
	})

	t.Run("should return the pinned secrets of a folder two direct imports away", func(t *testing.T) {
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
			[]importedGroup{{Env: "staging", Path: "/", Secrets: map[string]string{"DEV_KEY": "dev-value"}}},
			importedSecrets(t, tn.Admin, proj, "prod", "/"))
	})

	t.Run("should return the secrets of a folder three direct imports away", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		secretmanager.CreateSecret(t, proj, "dev", "DEV_KEY", "dev-value")
		secretmanager.CreateFolder(t, proj, "staging", stagingApp.Path)
		secretmanager.CreateImport(t, proj, "staging", devRoot, secretmanager.IntoPath(stagingApp.Path))
		secretmanager.CreateImport(t, proj, "staging", stagingApp)

		// Action
		secretmanager.CreateImport(t, proj, "prod", stagingRoot)

		// Assert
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
