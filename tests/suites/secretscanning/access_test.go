package secretscanning_test

import (
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture/secretscanning"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/stretchr/testify/require"
)

func TestSecretScanning_Access(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	outsiders := []struct {
		name string
		new  func(t *testing.T, tn *harness.Tenant) *harness.Principal
		// A list names a project, which another organization can't tell exists.
		listFindingsStatus int
	}{
		{
			name:               "a member without access to the project",
			new:                func(t *testing.T, tn *harness.Tenant) *harness.Principal { return tn.NewUser(t) },
			listFindingsStatus: http.StatusForbidden,
		},
		{
			name:               "an admin of another organization",
			new:                func(t *testing.T, _ *harness.Tenant) *harness.Principal { return h.NewTenant(t).Admin },
			listFindingsStatus: http.StatusNotFound,
		},
	}

	for _, outsider := range outsiders {
		t.Run("should refuse "+outsider.name+" and keep the data source when they read, change or delete it", func(t *testing.T) {
			t.Parallel()

			// Setup
			tn := h.NewTenant(t)
			ds := secretscanning.NewGitLabDataSource(t, tn)
			hooks := ds.GitLab.Hooks(t, ds.Repository)
			actor := outsider.new(t, tn)

			// Action
			read, readErr := actor.API.GetGitLabDataSourceWithResponse(t.Context(), ds.ID)
			updated, updateErr := actor.API.UpdateGitLabDataSourceWithResponse(t.Context(), ds.ID,
				api.UpdateGitLabDataSourceJSONRequestBody{Name: new("renamed")})
			deleted, deleteErr := actor.API.DeleteGitLabDataSourceWithResponse(t.Context(), ds.ID)

			// Assert
			require.NoError(t, readErr)
			require.NoError(t, updateErr)
			require.NoError(t, deleteErr)
			require.Equalf(t, http.StatusForbidden, read.StatusCode(), "%s", apierr.Body(read.Body))
			require.Equalf(t, http.StatusForbidden, updated.StatusCode(), "%s", apierr.Body(updated.Body))
			require.Equalf(t, http.StatusForbidden, deleted.StatusCode(), "%s", apierr.Body(deleted.Body))
			kept, err := tn.Admin.API.GetGitLabDataSourceWithResponse(t.Context(), ds.ID)
			require.NoError(t, err)
			require.NotNilf(t, kept.JSON200, "reading it as the admin returned %d: %s", kept.StatusCode(), apierr.Body(kept.Body))
			require.Equal(t, ds.Name, kept.JSON200.DataSource.Name)
			require.Equal(t, hooks, ds.GitLab.Hooks(t, ds.Repository))
		})

		t.Run("should refuse "+outsider.name+" and keep the finding open when they read or resolve it", func(t *testing.T) {
			t.Parallel()

			// Setup
			tn := h.NewTenant(t)
			ds := secretscanning.NewGitLabDataSource(t, tn)
			ds.Push(t, secretscanning.Commit("GITHUB_TOKEN="+secretscanning.LeakedToken()+"\n"))
			found := secretscanning.WaitForFinding(t, tn.Admin, ds.ID, func(f secretscanning.Finding) bool { return f.Status == "unresolved" })
			actor := outsider.new(t, tn)

			// Action
			listed, listErr := actor.API.ListSecretScanningFindingsWithResponse(t.Context(),
				&api.ListSecretScanningFindingsParams{ProjectId: &ds.ProjectID})
			resolved, resolveErr := actor.API.UpdateSecretScanningFindingWithResponse(t.Context(), found.ID.String(),
				api.UpdateSecretScanningFindingJSONRequestBody{Status: new(api.UpdateSecretScanningFindingJSONBodyStatusResolved)})

			// Assert
			require.NoError(t, listErr)
			require.NoError(t, resolveErr)
			require.Equalf(t, outsider.listFindingsStatus, listed.StatusCode(), "%s", apierr.Body(listed.Body))
			require.Equalf(t, http.StatusForbidden, resolved.StatusCode(), "%s", apierr.Body(resolved.Body))
			require.Equal(t, []secretscanning.Finding{found}, secretscanning.Findings(t, tn.Admin, ds.ID))
		})
	}
}
