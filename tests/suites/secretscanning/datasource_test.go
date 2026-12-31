package secretscanning_test

import (
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fakes/gitlab"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func TestDataSource_Delete(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should remove the data source and the webhook bound to it on GitLab", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		conn := fixture.NewAppConnection(t, tn, fixture.GitLabAccessTokenAppConnection)
		gl := gitlab.Open(t, conn.FakenetAdmin(t), conn.Nonce())
		gl.Seed(t, gitlab.WithProject("acme/app"))
		dataSourceID := newProjectScopeDataSource(t, tn, conn, gl.State(t).Projects["acme/app"].ID)
		hooks := gl.Hooks(t, "acme/app")
		require.Len(t, hooks, 1)
		require.NotEmpty(t, hooks[0].Token)
		require.Equal(t, map[string]string{"x-data-source-id": dataSourceID.String()}, hooks[0].CustomHeaders)

		// Action
		deleted, err := tn.Admin.API.DeleteGitLabDataSourceWithResponse(t.Context(), dataSourceID)

		// Assert
		require.NoError(t, err)
		require.NotNilf(t, deleted.JSON200, "deleting the data source returned %d: %s", deleted.StatusCode(), apierr.Body(deleted.Body))
		got, err := tn.Admin.API.GetGitLabDataSourceWithResponse(t.Context(), dataSourceID)
		require.NoError(t, err)
		require.Equalf(t, http.StatusNotFound, got.StatusCode(), "%s", apierr.Body(got.Body))
		gl.ExpectEvent[gitlab.HookRemoved](t, func(e gitlab.HookRemoved) bool { return e.HookID == hooks[0].ID })
		require.Empty(t, gl.Hooks(t, "acme/app"))
	})
}

// newProjectScopeDataSource creates a data source that scans new commits of one GitLab project.
func newProjectScopeDataSource(t *testing.T, tn *harness.Tenant, conn *fixture.AppConnection, gitLabProjectID int) uuid.UUID {
	t.Helper()
	body := api.CreateGitLabDataSourceJSONRequestBody{
		Name:                    "gitlab-" + id.Short(),
		ConnectionId:            conn.ID,
		IsHistoricalScanEnabled: new(false),
		IsScanNewCommitsEnabled: new(true),
	}
	require.NoError(t, body.Config.FromCreateGitLabDataSourceJSONBodyConfig2(api.CreateGitLabDataSourceJSONBodyConfig2{
		Scope:     api.CreateGitLabDataSourceJSONBodyConfig2ScopeProject,
		ProjectId: float32(gitLabProjectID),
	}))
	res, err := tn.Admin.API.CreateGitLabDataSourceWithResponse(t.Context(), body)
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "creating the data source returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	return res.JSON200.DataSource.Id
}
