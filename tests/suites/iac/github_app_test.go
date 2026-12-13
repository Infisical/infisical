package iac_test

import (
	"bytes"
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fakes/github"
	"github.com/Infisical/infisical/tests/fakes/oauth"
	"github.com/Infisical/infisical/tests/fixture"
	fixturepam "github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/infra/fakenet"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func TestIacGitHubApp(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should list the repositories and branches the installation can see", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newIacProject(t, tn)
		other := "acme/other-" + id.Short()
		proj.gh.Seed(t, github.RepoAt(other, "release", commitSHA(t), nil))
		connectionID := uuid.MustParse(proj.appConn)

		// Action
		repositories, err := tn.Admin.API.ListGitHubIacRepositoriesWithResponse(t.Context(), connectionID)
		require.NoError(t, err)
		branches, err := tn.Admin.API.ListGitHubIacBranchesWithResponse(t.Context(), connectionID,
			&api.ListGitHubIacBranchesParams{Repository: other})
		require.NoError(t, err)

		// Assert
		require.NotNilf(t, repositories.JSON200, "listing repositories returned %d: %s", repositories.StatusCode(), apierr.Body(repositories.Body))
		names := []string{}
		for _, repository := range repositories.JSON200.Repositories {
			names = append(names, repository.Name)
		}
		require.ElementsMatch(t, []string{proj.repo, other}, names)
		require.NotNilf(t, branches.JSON200, "listing branches returned %d: %s", branches.StatusCode(), apierr.Body(branches.Body))
		require.Len(t, branches.JSON200.Branches, 1)
		require.Equal(t, "release", branches.JSON200.Branches[0].Name)
	})

	t.Run("should refuse to list branches of something that is not a repository name", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newIacProject(t, tn)

		// Action
		res, err := tn.Admin.API.ListGitHubIacBranchesWithResponse(t.Context(), uuid.MustParse(proj.appConn),
			&api.ListGitHubIacBranchesParams{Repository: "acme/infra/../../user"})
		require.NoError(t, err)

		// Assert
		require.Equal(t, http.StatusUnprocessableEntity, res.StatusCode(), apierr.Body(res.Body))
		require.Zero(t, proj.gh.Received(t, "GET", "/user"), "GitHub was called with the invalid name")
	})

	t.Run("should refuse an installation the authorizing user cannot reach", func(t *testing.T) {
		t.Parallel()

		// Setup: the user who finishes the install callback has the app installed, and names another installation.
		tn := h.NewTenant(t)
		adminURL := fixture.FakenetAdmin(t, tn)
		code := id.Nonce()
		fakenet.Track(t, adminURL, github.Service.Host(), code)
		fakenet.Track(t, adminURL, oauth.GitHub.Host(), code)
		gh := github.Open(t, adminURL, code)
		gh.Seed(t, github.AppInstalled())
		someoneElses := github.InstallationIDString(id.Nonce())
		body, err := fixture.GitHubIacAppConnectionBody("github-iac-"+id.Short(), code, someoneElses)
		require.NoError(t, err)

		// Action
		res, err := tn.Admin.API.CreateGitHubIacAppConnectionWithBodyWithResponse(t.Context(), "application/json", bytes.NewReader(body))
		require.NoError(t, err)

		// Assert
		require.Equal(t, http.StatusForbidden, res.StatusCode(), apierr.Body(res.Body))
		require.Contains(t, apierr.Body(res.Body), "User does not have access to the provided installation")
		require.Equal(t, 1, gh.Received(t, "GET", "/user/installations"))
	})

	t.Run("should refuse a repository the installation cannot see and keep the connection as it was", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newIacProject(t, tn)

		// Action
		res, err := tn.Admin.API.SaveIacVcsConnectionWithBodyWithResponse(t.Context(), proj.project.ID, "application/json",
			fixturepam.JSONBody(t, map[string]any{"appConnectionId": proj.appConn, "repository": "acme/private-" + id.Short(), "branch": branch}))
		require.NoError(t, err)

		// Assert
		require.Equal(t, http.StatusBadRequest, res.StatusCode(), apierr.Body(res.Body))
		require.Equal(t, proj.repo, proj.trackedRepository(t))
	})

	t.Run("should refuse a personal access token connection and keep the connection as it was", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newIacProject(t, tn)
		pat := fixture.NewAppConnection(t, tn, fixture.GitHubPATAppConnection)
		github.Open(t, pat.FakenetAdmin(t), pat.Nonce()).Seed(t, github.RepoAt(proj.repo, branch, proj.head, nil))

		// Action
		res, err := tn.Admin.API.SaveIacVcsConnectionWithBodyWithResponse(t.Context(), proj.project.ID, "application/json",
			fixturepam.JSONBody(t, map[string]any{"appConnectionId": pat.ID, "repository": proj.repo, "branch": branch}))
		require.NoError(t, err)

		// Assert
		require.GreaterOrEqual(t, res.StatusCode(), 400, apierr.Body(res.Body))
		require.Less(t, res.StatusCode(), 500, apierr.Body(res.Body))
		connection, err := tn.Admin.API.GetIacVcsConnectionWithResponse(t.Context(), proj.project.ID)
		require.NoError(t, err)
		require.NotNil(t, connection.JSON200)
		require.Equal(t, proj.appConn, connection.JSON200.Connection.AppConnectionId)
	})

	t.Run("should start nothing for a signed event from another installation of the app", func(t *testing.T) {
		t.Parallel()

		// Setup: another customer's installation has a repository of the same name.
		tn := h.NewTenant(t)
		proj := newIacProject(t, tn)
		payload := proj.pushPayload(proj.head)
		payload["installation"] = map[string]any{"id": github.InstallationID(id.Nonce())}

		// Action
		res := proj.deliver(t, "push", "", payload)

		// Assert
		require.NotNilf(t, res.JSON200, "the webhook returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
		require.Empty(t, res.JSON200.RunIds)
		require.Zero(t, proj.runCount(t), "another installation's push queued a run")
	})
}

func (proj *iacProject) trackedRepository(t *testing.T) string {
	t.Helper()
	connection, err := proj.tn.Admin.API.GetIacVcsConnectionWithResponse(t.Context(), proj.project.ID)
	require.NoError(t, err)
	require.NotNil(t, connection.JSON200)
	require.NotNil(t, connection.JSON200.Connection)
	return connection.JSON200.Connection.Repository
}
