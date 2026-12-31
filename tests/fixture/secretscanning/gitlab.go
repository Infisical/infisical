package secretscanning

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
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

// GitLabDataSource is a data source that scans new commits of one project on the fake
// GitLab. It never scans history, which would clone the project.
type GitLabDataSource struct {
	ID        uuid.UUID
	Name      string
	ProjectID string
	// Repository is the GitLab project's full path.
	Repository string
	GitLab     *gitlab.ControlPlane

	tn *harness.Tenant
}

// NewGitLabDataSource connects a new GitLab project to the organization's Secret Scanning
// project, as the admin does in the UI: a data source for the account, then the project.
func NewGitLabDataSource(tt *testing.T, tn *harness.Tenant) *GitLabDataSource {
	tt.Helper()

	conn := fixture.NewAppConnection(tt, tn, fixture.GitLabAccessTokenAppConnection)
	ds := &GitLabDataSource{
		Name:       "gitlab-" + id.Short(),
		Repository: "acme/app-" + id.Short(),
		GitLab:     gitlab.Open(tt, conn.FakenetAdmin(tt), conn.Nonce()),
		tn:         tn,
	}
	ds.GitLab.Seed(tt, gitlab.WithProject(ds.Repository))

	body := api.CreateGitLabDataSourceJSONRequestBody{
		Name:                    ds.Name,
		ConnectionId:            conn.ID,
		IsHistoricalScanEnabled: new(false),
		IsScanNewCommitsEnabled: new(true),
	}
	require.NoError(tt, body.Config.FromCreateGitLabDataSourceJSONBodyConfig1(api.CreateGitLabDataSourceJSONBodyConfig1{
		Scope: api.CreateGitLabDataSourceJSONBodyConfig1ScopeAccount,
	}))
	created, err := tn.Admin.API.CreateGitLabDataSourceWithResponse(tt.Context(), body)
	require.NoError(tt, err)
	require.NotNilf(tt, created.JSON200, "creating a GitLab data source returned %d: %s", created.StatusCode(), apierr.Body(created.Body))
	ds.ID, ds.ProjectID = created.JSON200.DataSource.Id, created.JSON200.DataSource.ProjectId

	added, err := tn.Admin.API.AddGitLabDataSourceResourceWithResponse(tt.Context(), ds.ID,
		api.AddGitLabDataSourceResourceJSONRequestBody{ResourceName: ds.Repository})
	require.NoError(tt, err)
	require.Equalf(tt, http.StatusOK, added.StatusCode(), "adding %s: %s", ds.Repository, apierr.Body(added.Body))
	return ds
}

// Commit is a new commit that adds a new file holding content.
func Commit(content string) gitlab.Commit {
	return gitlab.Commit{ID: id.Hex(20), Message: "Add deploy config", Files: []gitlab.File{{Path: "deploy-" + id.Short() + ".env", Content: content}}}
}

// Push pushes a commit to the repository and delivers the event to the webhook Infisical
// registered, with the token and headers it asked GitLab to send.
func (ds *GitLabDataSource) Push(tt *testing.T, commit gitlab.Commit) {
	tt.Helper()

	event, err := json.Marshal(ds.GitLab.Push(tt, ds.Repository, commit))
	require.NoError(tt, err)
	hooks := ds.GitLab.Hooks(tt, ds.Repository)
	require.Len(tt, hooks, 1, "the repository should have the one webhook Infisical adds")
	hook := hooks[0]
	require.True(tt, hook.PushEvents, "the webhook is not subscribed to pushes")
	require.Equal(tt, harness.From(tt).App().SiteURL()+"/secret-scanning/webhooks/gitlab", hook.URL)

	res, err := ds.tn.Anonymous(tt).ReceiveGitLabSecretScanningWebhookWithResponse(tt.Context(),
		func(_ context.Context, req *http.Request) error {
			req.Body = io.NopCloser(bytes.NewReader(event))
			req.ContentLength = int64(len(event))
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("X-Gitlab-Event", "Push Hook")
			req.Header.Set("X-Gitlab-Token", hook.Token)
			for name, value := range hook.CustomHeaders {
				req.Header.Set(name, value)
			}
			return nil
		})
	require.NoError(tt, err)
	require.Equalf(tt, http.StatusOK, res.StatusCode(), "delivering the push: %s", apierr.Body(res.Body))
}
