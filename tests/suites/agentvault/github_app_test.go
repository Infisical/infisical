package agentvault_test

import (
	"bytes"
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fakes/github"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/wait"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func gitHubServiceBody(t *testing.T, projectID string, connectionID uuid.UUID, name, contents string, maxSessionSeconds int, ids ...int64) *bytes.Reader {
	t.Helper()
	body := map[string]any{
		"type": "http", "name": name, "hostPattern": "api.github.com",
		"credential": map[string]any{
			"type": "github-app", "connectionId": connectionID,
			"repositories": map[string]any{"type": "selected", "ids": ids},
			"permissions":  map[string]string{"contents": contents}, "maxSessionSeconds": maxSessionSeconds,
		},
	}
	if projectID != "" {
		body["projectId"] = projectID
	}
	raw, err := json.Marshal(body)
	require.NoError(t, err)
	return bytes.NewReader(raw)
}

func gitHubBundle(t *testing.T, p *fixture.Project, conn *fixture.AppConnection, member *harness.Principal, name, repo, contents string, maxSessionSeconds int) (uuid.UUID, uuid.UUID) {
	t.Helper()
	admin := p.Tenant().Admin.API
	created, err := admin.CreateAgentVaultServiceWithBodyWithResponse(t.Context(), "application/json", gitHubServiceBody(t, p.ID, conn.ID, name, contents, maxSessionSeconds, github.RepositoryID(repo)))
	require.NoError(t, err)
	requireStatus(t, http.StatusOK, created.StatusCode(), created.Body)
	service, err := created.JSON200.Service.AsCreateAgentVaultService200JSONResponseBodyService0()
	require.NoError(t, err)
	bundle, err := admin.CreateAgentVaultAccessBundleWithResponse(t.Context(), api.CreateAgentVaultAccessBundleJSONRequestBody{ProjectId: &p.ID, Name: name})
	require.NoError(t, err)
	requireStatus(t, http.StatusOK, bundle.StatusCode(), bundle.Body)
	id := bundle.JSON200.AccessBundle.Id
	added, err := admin.AddAgentVaultAccessBundleServiceWithResponse(t.Context(), id, api.AddAgentVaultAccessBundleServiceJSONRequestBody{ServiceIds: []uuid.UUID{service.Id}})
	require.NoError(t, err)
	requireStatus(t, http.StatusOK, added.StatusCode(), added.Body)
	grant, err := admin.AddAgentVaultAccessBundleMembersWithResponse(t.Context(), id, api.AddAgentVaultAccessBundleMembersJSONRequestBody{MachineIdentityIds: &[]uuid.UUID{member.ID}})
	require.NoError(t, err)
	requireStatus(t, http.StatusOK, grant.StatusCode(), grant.Body)
	return id, service.Id
}

func TestAgentVaultService_GitHubApp(t *testing.T) {
	t.Parallel()
	h := harness.From(t)
	const repoA, repoB = "acme/releases", "acme/docs"
	t.Run("should scope each session to its repositories and permissions and revoke only the removed grant", func(t *testing.T) {
		t.Parallel()
		// Setup
		tn := h.NewTenant(t)
		p := fixture.NewProject(t, tn, fixture.WithProjectType("agent-vault"))
		conn := fixture.NewAppConnection(t, tn, fixture.GitHubAppConnectionWith(github.Login("acme"), github.RepoAt(repoA, "main", "abc12345", nil), github.RepoAt(repoB, "main", "def45678", nil)))
		gh := github.Open(t, conn.FakenetAdmin(t), conn.Nonce())
		admin := tn.Admin.API
		installation, err := admin.DescribeAgentVaultGitHubInstallationWithResponse(t.Context(), conn.ID, &api.DescribeAgentVaultGitHubInstallationParams{ProjectId: &p.ID})
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, installation.StatusCode(), installation.Body)
		require.Len(t, installation.JSON200.Installation.Repositories, 2)
		require.NotContains(t, string(installation.Body), `"repositorySelection"`)
		release := p.NewMachineIdentity(t, fixture.WithRoles("member"))
		reader := p.NewMachineIdentity(t, fixture.WithRoles("member"))
		bundle, service := gitHubBundle(t, p, conn, release, "release", repoA, "write", 900)
		gitHubBundle(t, p, conn, reader, "docs", repoB, "read", 3600)
		proxy, err := admin.CreateAgentVaultProxyWithResponse(t.Context(), api.CreateAgentVaultProxyJSONRequestBody{ProjectId: &p.ID, Name: "runner"})
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, proxy.StatusCode(), proxy.Body)
		client := tn.Client(t, proxy.JSON200.ProxyToken)
		resolve := func(token string) int {
			t.Helper()
			res, err := client.ResolveAgentVaultSessionWithBodyWithResponse(t.Context(), &api.ResolveAgentVaultSessionParams{XInfisicalAgentSession: &token}, "application/json", bytes.NewBufferString("{}"))
			require.NoError(t, err)
			if res.StatusCode() == http.StatusOK {
				require.Len(t, res.JSON200.Services, 1)
			}
			return res.StatusCode()
		}
		session := func(actor *harness.Principal, name, ttl string) *api.CreateAgentVaultSessionResponse {
			t.Helper()
			created, err := actor.API.CreateAgentVaultSessionWithResponse(t.Context(), api.CreateAgentVaultSessionJSONRequestBody{ProjectId: &p.ID, AccessBundle: &name, Ttl: &ttl})
			require.NoError(t, err)
			return created
		}
		// Exclude connection setup, but count every content token minted during the sessions.
		baseline := len(gh.State(t).InstallationTokens)
		issued := func() []github.InstallationToken {
			t.Helper()
			var result []github.InstallationToken
			for _, token := range gh.State(t).InstallationTokens[baseline:] {
				if token.Permissions["contents"] == "" {
					require.Equal(t, map[string]string{"metadata": "read"}, token.Permissions)
					require.True(t, token.Revoked)
					continue
				}
				result = append(result, token)
			}
			return result
		}
		denied := session(reader, "release", "1h")
		requireStatus(t, http.StatusBadRequest, denied.StatusCode(), denied.Body)
		require.Empty(t, issued())
		// Action
		first := session(release, "release", "1h")
		requireStatus(t, http.StatusOK, first.StatusCode(), first.Body)
		second := session(reader, "docs", "1h")
		requireStatus(t, http.StatusOK, second.StatusCode(), second.Body)
		a, b := first.JSON200.Session, second.JSON200.Session
		require.NotNil(t, a.ExpiresAt)
		require.WithinDuration(t, a.CreatedAt.Add(15*time.Minute), *a.ExpiresAt, 5*time.Second)
		require.Equal(t, http.StatusOK, resolve(a.Token))
		require.Equal(t, http.StatusOK, resolve(b.Token))
		expanded, err := admin.UpdateAgentVaultServiceWithBodyWithResponse(t.Context(), service, "application/json", gitHubServiceBody(t, "", conn.ID, "release", "write", 900, github.RepositoryID(repoA), github.RepositoryID(repoB)))
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, expanded.StatusCode(), expanded.Body)
		current, err := release.API.GetAgentVaultSessionWithResponse(t.Context(), a.Id)
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, current.StatusCode(), current.Body)
		require.NotNil(t, current.JSON200.Session.Github)
		require.Equal(t, []string{repoA}, current.JSON200.Session.Github.Repositories)
		require.Equal(t, http.StatusOK, resolve(a.Token))
		revoked, err := admin.RevokeAgentVaultAccessBundleMembersWithResponse(t.Context(), bundle, api.RevokeAgentVaultAccessBundleMembersJSONRequestBody{MachineIdentityIds: &[]uuid.UUID{release.ID}})
		require.NoError(t, err)
		// Assert
		requireStatus(t, http.StatusOK, revoked.StatusCode(), revoked.Body)
		require.Equal(t, http.StatusUnauthorized, resolve(a.Token))
		require.Equal(t, http.StatusOK, resolve(b.Token))
		again := session(release, "release", "1h")
		requireStatus(t, http.StatusBadRequest, again.StatusCode(), again.Body)
		wait.Until(t, "the release token to be revoked at GitHub", func() bool { tokens := issued(); return len(tokens) == 2 && tokens[0].Revoked })
		tokens := issued()
		require.Len(t, tokens, 2)
		require.Equal(t, []int64{github.RepositoryID(repoA)}, tokens[0].RepositoryIDs)
		require.Equal(t, map[string]string{"contents": "write", "metadata": "read"}, tokens[0].Permissions)
		require.True(t, tokens[0].Revoked)
		require.Equal(t, []int64{github.RepositoryID(repoB)}, tokens[1].RepositoryIDs)
		require.Equal(t, map[string]string{"contents": "read", "metadata": "read"}, tokens[1].Permissions)
		require.False(t, tokens[1].Revoked)
		require.NotNil(t, b.ExpiresAt)
		require.WithinDuration(t, b.CreatedAt.Add(time.Hour), *b.ExpiresAt, 5*time.Second)
		require.False(t, b.ExpiresAt.After(tokens[1].ExpiresAt))

		short := session(reader, "docs", "5m")
		requireStatus(t, http.StatusOK, short.StatusCode(), short.Body)
		c := short.JSON200.Session
		require.NotNil(t, c.ExpiresAt)
		require.WithinDuration(t, c.CreatedAt.Add(5*time.Minute), *c.ExpiresAt, 5*time.Second)
		require.Len(t, issued(), 3)
	})

	t.Run("should refuse a repository outside the installation without saving a service", func(t *testing.T) {
		t.Parallel()
		// Setup
		tn := h.NewTenant(t)
		p := fixture.NewProject(t, tn, fixture.WithProjectType("agent-vault"))
		conn := fixture.NewAppConnection(t, tn, fixture.GitHubAppConnectionWith(github.Login("acme"), github.RepoAt(repoA, "main", "abc12345", nil)))
		// Action
		result, err := tn.Admin.API.CreateAgentVaultServiceWithBodyWithResponse(t.Context(), "application/json", gitHubServiceBody(t, p.ID, conn.ID, "outside", "read", 900, github.RepositoryID(repoB)))
		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusBadRequest, result.StatusCode(), result.Body)
		listed, err := tn.Admin.API.ListAgentVaultServicesWithResponse(t.Context(), &api.ListAgentVaultServicesParams{ProjectId: &p.ID})
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, listed.StatusCode(), listed.Body)
		require.Empty(t, listed.JSON200.Services)
	})
}
