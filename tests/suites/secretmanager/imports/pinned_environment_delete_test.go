package imports_test

import (
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/fixture/secretmanager"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/spec"
	"github.com/stretchr/testify/require"
)

func projectEnvID(t *testing.T, proj *fixture.Project, slug string) string {
	t.Helper()
	res, err := proj.Tenant().Admin.API.GetProjectByIdWithResponse(t.Context(), proj.ID)
	require.NoError(t, err)
	require.Truef(t, res.JSON200 != nil && res.JSON200.Project != nil, "reading the project returned %d: %s",
		res.StatusCode(), apierr.Body(res.Body))
	for _, env := range res.JSON200.Project.Environments {
		if env.Slug == slug {
			return env.Id
		}
	}
	require.Failf(t, "environment not found", "environment %s is not active", slug)
	return ""
}

func deleteEnvironment(t *testing.T, proj *fixture.Project, slug string, hard bool) string {
	t.Helper()
	id := projectEnvID(t, proj, slug)
	params := &api.DeleteEnvironmentParams{}
	if hard {
		params.HardDelete = new(api.DeleteEnvironmentParamsHardDeleteTrue)
	}
	res, err := proj.Tenant().Admin.API.DeleteEnvironmentWithResponse(t.Context(), proj.ID, id, params)
	require.NoError(t, err)
	require.Equalf(t, http.StatusOK, res.StatusCode(), "deleting environment %s returned %s", slug, apierr.Body(res.Body))
	return id
}

func TestPinnedImport_EnvironmentDelete(t *testing.T) {
	t.Parallel()

	t.Run("should stop serving a hard-deleted environment's secrets through a pinned import that read it further down the chain", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `dev pins staging, which pinned prod, so dev's pins point at prod's versions. Deleting prod
			removes staging's import, but not those pins, since versions keep no environment.`)

		// Setup
		c := newChain(t, nil, "KEY", "value")
		secretmanager.CreateSecret(t, c.proj, "staging", "OWN", "own-value")

		// Action
		deleteEnvironment(t, c.proj, "prod", true)

		// Assert
		require.Empty(t, listImports(t, c.proj, "staging", "/"))
		require.Equal(t, map[string][]string{"OWN": {"own-value"}}, served(t, c.proj, "dev"))
	})

	t.Run("should close the open change request of a pinned import that a hard-deleted environment takes with it", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, heldByChangePolicy)

		// Setup
		tn := harness.From(t).NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		importID := createPinnedImport(t, proj, "dev", prodRoot)
		secretmanager.CreateApprovalPolicy(t, proj, devRoot, tn.Admin)
		secretmanager.CreateSecret(t, proj, "prod", "KEY", "value")
		id := waitImportRequest(t, proj, importID)

		// Action
		deleteEnvironment(t, proj, "prod", true)

		// Assert
		require.Empty(t, listImports(t, proj, "dev", "/"))
		require.Empty(t, openImportRequests(t, proj, importID))
		require.Equal(t, "close", getImportRequest(t, proj, id).Status)
	})

	t.Run("should hide a soft-deleted environment's secrets from a pinned import further down the chain until it is restored", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `A soft-deleted source is hidden from reads, as a direct import of it is. dev reads prod's
			versions through staging, which is still live, so the read checks where each version lives.`)

		// Setup
		c := newChain(t, nil, "KEY", "value")
		prodID := deleteEnvironment(t, c.proj, "prod", false)
		hidden := served(t, c.proj, "dev")

		// Action
		res, err := c.tn.Admin.API.RestoreEnvironmentWithResponse(t.Context(), c.proj.ID, prodID)

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, res.StatusCode(), "restoring prod returned %s", apierr.Body(res.Body))
		require.Equal(t, map[string][]string{}, hidden)
		require.Equal(t, map[string][]string{"KEY": {"value"}}, served(t, c.proj, "dev"))
	})
}
