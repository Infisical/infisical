package imports_test

import (
	"net/http"
	"reflect"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/fixture/secretmanager"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/spec"
	"github.com/Infisical/infisical/tests/internal/wait"
	"github.com/stretchr/testify/require"
)

const chainFollowsTheWorker = `Deleting or restoring an environment changes the imports that read it in the same
	request. An import further down the chain follows when the job that reconciles pins runs for
	the folder in between, so the test waits for what it serves.`

const environmentDeleteUnderChangePolicy = `Deleting an environment takes its secrets away from the pinned imports that
	read it. A destination under a secret change policy keeps serving them and gets a change
	request that removes them instead, as it does when a secret is deleted at the source.`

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

func restoreEnvironment(t *testing.T, proj *fixture.Project, id string) {
	t.Helper()
	res, err := proj.Tenant().Admin.API.RestoreEnvironmentWithResponse(t.Context(), proj.ID, id)
	require.NoError(t, err)
	require.Equalf(t, http.StatusOK, res.StatusCode(), "restoring environment %s returned %s", id, apierr.Body(res.Body))
}

func waitServed(t *testing.T, proj *fixture.Project, env string, want map[string][]string) {
	t.Helper()
	var got map[string][]string
	wait.Until(t, "the folder to serve the expected imported secrets", func() bool {
		got = served(t, proj, env)
		return reflect.DeepEqual(want, got)
	}, replicationBudget)
	require.Equal(t, want, got)
}

func TestPinnedImport_EnvironmentDelete(t *testing.T) {
	t.Parallel()

	t.Run("should stop serving a hard-deleted environment's secrets through a pinned import that read it further down the chain", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, chainFollowsTheWorker)

		// Setup
		c := newChain(t, nil, "KEY", "value")
		secretmanager.CreateSecret(t, c.proj, "staging", "OWN", "own-value")
		waitServed(t, c.proj, "dev", map[string][]string{"KEY": {"value"}, "OWN": {"own-value"}})

		// Action
		deleteEnvironment(t, c.proj, "prod", true)

		// Assert
		require.Empty(t, listImports(t, c.proj, "staging", "/"))
		waitServed(t, c.proj, "dev", map[string][]string{"OWN": {"own-value"}})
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

	t.Run("should stop serving a soft-deleted environment's secrets down the chain and serve them again once it is restored", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, chainFollowsTheWorker)

		// Setup
		c := newChain(t, nil, "KEY", "value")
		prodID := deleteEnvironment(t, c.proj, "prod", false)
		require.Empty(t, served(t, c.proj, "staging"))
		waitServed(t, c.proj, "dev", map[string][]string{})

		// Action
		restoreEnvironment(t, c.proj, prodID)

		// Assert
		require.Equal(t, map[string][]string{"KEY": {"value"}}, served(t, c.proj, "staging"))
		waitServed(t, c.proj, "dev", map[string][]string{"KEY": {"value"}})
	})
}

func TestPinnedImport_EnvironmentDeleteUnderChangePolicy(t *testing.T) {
	t.Parallel()

	t.Run("should keep serving a soft-deleted environment's secrets and replace the pending request with one that removes each", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, environmentDeleteUnderChangePolicy)

		// Setup
		p := newHeldImport(t, "KEY", "before", "OTHER", "other-value")
		secretmanager.UpdateSecret(t, p.proj, "staging", "KEY", "after")
		pending := waitImportRequest(t, p.proj, p.importID)

		// Action
		deleteEnvironment(t, p.proj, "staging", false)

		// Assert
		id := waitImportRequest(t, p.proj, p.importID, pending)
		require.Equal(t, openRequestOn(p.importID, "dev", id,
			pinChange{Op: "delete", Key: "KEY", Pinned: "before"},
			pinChange{Op: "delete", Key: "OTHER", Pinned: "other-value"}),
			getImportRequest(t, p.proj, id))
		replaced := getImportRequest(t, p.proj, pending)
		require.Equal(t, []any{"close", false}, []any{replaced.Status, replaced.HasMerged})
		require.Equal(t, map[string][]string{"KEY": {"before"}, "OTHER": {"other-value"}}, served(t, p.proj, "dev"))
	})

	t.Run("should close the request to remove an environment's secrets when the environment is restored", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `Restoring the environment puts the source back as the destination pins it, so nothing is left
			to approve. The job that reconciles pins closes the request, so the test waits for it.`)

		// Setup
		p := newHeldImport(t, "KEY", "value")
		stagingID := deleteEnvironment(t, p.proj, "staging", false)
		id := waitImportRequest(t, p.proj, p.importID)

		// Action
		restoreEnvironment(t, p.proj, stagingID)

		// Assert
		waitNoImportRequest(t, p.proj, p.importID)
		closed := getImportRequest(t, p.proj, id)
		require.Equal(t, []any{"close", false}, []any{closed.Status, closed.HasMerged})
		require.Equal(t, map[string][]string{"KEY": {"value"}}, served(t, p.proj, "dev"))
	})

	t.Run("should serve a restored environment's secrets again only through a new request when their removal was merged", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `The policy governs what the destination serves, so secrets whose removal was approved come back
			only through another request. The job that reconciles pins opens it after the restore.`)

		// Setup
		p := newHeldImport(t, "KEY", "value")
		stagingID := deleteEnvironment(t, p.proj, "staging", false)
		approveAndMerge(t, p.tn.Admin, waitImportRequest(t, p.proj, p.importID))
		require.Empty(t, served(t, p.proj, "dev"))

		// Action
		restoreEnvironment(t, p.proj, stagingID)

		// Assert
		id := waitImportRequest(t, p.proj, p.importID)
		require.Equal(t, openRequestOn(p.importID, "dev", id, pinChange{Op: "create", Key: "KEY", Value: "value"}),
			getImportRequest(t, p.proj, id))
		require.Empty(t, served(t, p.proj, "dev"))
		approveAndMerge(t, p.tn.Admin, id)
		require.Equal(t, map[string][]string{"KEY": {"value"}}, served(t, p.proj, "dev"))
	})

	t.Run("should replace the pending request down the chain when the environment is hard-deleted and stop serving once the new one is merged", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `dev pins staging, which pinned prod. Deleting prod removes staging's import with it, and dev is
			under a change policy, so the job that reconciles pins opens a request instead of removing what dev
			pins. A request left open would pin a version of the deleted environment when merged.`)

		// Setup
		c := newChain(t, []string{"dev"}, "KEY", "before")
		secretmanager.UpdateSecret(t, c.proj, "prod", "KEY", "after")
		pending := waitImportRequest(t, c.proj, c.devImport)

		// Action
		deleteEnvironment(t, c.proj, "prod", true)

		// Assert
		id := waitImportRequest(t, c.proj, c.devImport, pending)
		require.Equal(t, openRequestOn(c.devImport, "dev", id, pinChange{Op: "delete", Key: "KEY", Pinned: "before"}),
			getImportRequest(t, c.proj, id))
		replaced := getImportRequest(t, c.proj, pending)
		require.Equal(t, []any{"close", false}, []any{replaced.Status, replaced.HasMerged})
		require.Equal(t, map[string][]string{"KEY": {"before"}}, served(t, c.proj, "dev"))
		approveAndMerge(t, c.tn.Admin, id)
		require.Empty(t, served(t, c.proj, "dev"))
	})
}
