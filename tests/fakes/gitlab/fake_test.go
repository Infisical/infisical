package gitlab_test

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/Infisical/infisical/tests/fakes/gitlab"
	"github.com/Infisical/infisical/tests/infra/fakenet"
	"github.com/stretchr/testify/require"
)

const (
	token = "tok-a"
	hooks = "/api/v4/projects/acme%2Fapp/hooks"
)

func newAccount(t *testing.T) (*httptest.Server, *gitlab.ControlPlane) {
	t.Helper()
	srv := fakenet.New(gitlab.Service)
	fakes := httptest.NewServer(srv)
	t.Cleanup(fakes.Close)
	admin := httptest.NewServer(srv.Admin(nil))
	t.Cleanup(admin.Close)
	require.NoError(t, fakenet.Listen(t.Context(), admin.URL, ""))
	fakenet.Track(t, admin.URL, gitlab.Service.Host(), token)
	return fakes, gitlab.Open(t, admin.URL, token)
}

func call(t *testing.T, fakes *httptest.Server, token, method, path string, body any) (*http.Response, string) {
	t.Helper()
	var r io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		require.NoError(t, err)
		r = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(t.Context(), method, fakes.URL+path, r)
	require.NoError(t, err)
	req.Host = gitlab.Service.Host()
	req.Header.Set("PRIVATE-TOKEN", token)
	res, err := fakes.Client().Do(req)
	require.NoError(t, err)
	defer func() { _ = res.Body.Close() }()
	out, err := io.ReadAll(res.Body)
	require.NoError(t, err)
	return res, string(out)
}

func TestGitLabFake_Hooks(t *testing.T) {
	t.Run("should store a hook added by project path without returning its token or header values", func(t *testing.T) {
		// Setup
		fakes, gl := newAccount(t)
		gl.Seed(t, gitlab.WithProject("acme/app"))

		// Action
		res, body := call(t, fakes, token, http.MethodPost, hooks, map[string]any{
			"url": "https://infisical.test/hook", "token": "hook-token",
			"custom_headers": []map[string]string{{"key": "x-source", "value": "source-1"}},
		})

		// Assert
		require.Equal(t, http.StatusCreated, res.StatusCode)
		require.NotContains(t, body, "hook-token")
		require.NotContains(t, body, "source-1")
		stored := gl.Hooks(t, "acme/app")
		require.Len(t, stored, 1)
		require.Equal(t, "hook-token", stored[0].Token)
		require.Equal(t, map[string]string{"x-source": "source-1"}, stored[0].CustomHeaders)
		gl.ExpectEvent[gitlab.HookCreated](t, func(e gitlab.HookCreated) bool { return e.HookID == stored[0].ID })
	})

	t.Run("should keep a hook's token when an edit leaves it out", func(t *testing.T) {
		// Setup
		fakes, gl := newAccount(t)
		gl.Seed(t, gitlab.WithProject("acme/app"))
		call(t, fakes, token, http.MethodPost, hooks, map[string]any{"url": "https://infisical.test/hook", "token": "hook-token"})

		// Action
		res, _ := call(t, fakes, token, http.MethodPut, hooks+"/2", map[string]any{"url": "https://infisical.test/hook", "name": "renamed"})

		// Assert
		require.Equal(t, http.StatusOK, res.StatusCode)
		stored := gl.Hooks(t, "acme/app")
		require.Equal(t, "renamed", stored[0].Name)
		gl.ExpectEvent[gitlab.HookUpdated](t, nil)
		require.Equal(t, "hook-token", stored[0].Token)
	})

	t.Run("should remove a hook once and answer 404 after that", func(t *testing.T) {
		// Setup
		fakes, gl := newAccount(t)
		gl.Seed(t, gitlab.WithProject("acme/app"))
		call(t, fakes, token, http.MethodPost, hooks, map[string]any{"url": "https://infisical.test/hook"})

		// Action
		first, _ := call(t, fakes, token, http.MethodDelete, hooks+"/2", nil)
		second, _ := call(t, fakes, token, http.MethodDelete, hooks+"/2", nil)

		// Assert
		require.Equal(t, http.StatusNoContent, first.StatusCode)
		require.Equal(t, http.StatusNotFound, second.StatusCode)
		require.Empty(t, gl.Hooks(t, "acme/app"))
		gl.ExpectEvent[gitlab.HookRemoved](t, nil)
	})
}

func TestGitLabFake_Projects(t *testing.T) {
	t.Run("should page through projects with a next link until the last page", func(t *testing.T) {
		// Setup
		fakes, gl := newAccount(t)
		gl.Seed(t, gitlab.WithProject("acme/a"), gitlab.WithProject("acme/b"), gitlab.WithProject("acme/c"))

		// Action
		first, firstBody := call(t, fakes, token, http.MethodGet, "/api/v4/projects?per_page=2", nil)
		last, lastBody := call(t, fakes, token, http.MethodGet, "/api/v4/projects?per_page=2&page=2", nil)

		// Assert
		require.Contains(t, first.Header.Get("Link"), `rel="next"`)
		require.NotContains(t, firstBody, "acme/c")
		require.Empty(t, last.Header.Get("Link"))
		require.Contains(t, lastBody, "acme/c")
	})

	t.Run("should answer 404 for a project another token holds", func(t *testing.T) {
		// Setup
		fakes, gl := newAccount(t)
		gl.Seed(t, gitlab.WithProject("acme/app"))

		// Action
		res, _ := call(t, fakes, "tok-b", http.MethodGet, "/api/v4/projects/acme%2Fapp", nil)

		// Assert
		require.Equal(t, http.StatusNotFound, res.StatusCode)
	})
}

func TestGitLabFake_Commits(t *testing.T) {
	t.Run("should serve the parents and the diff of a pushed commit", func(t *testing.T) {
		// Setup
		fakes, gl := newAccount(t)
		event := gl.Push(t, "acme/app", gitlab.Commit{
			ID: "c1", Message: "add config", ParentIDs: []string{"c0"},
			Files: []gitlab.File{{Path: "app.env", Content: "A=1\nB=2\n"}},
		})
		commit := "/api/v4/projects/acme%2Fapp/repository/commits/" + event["after"].(string)

		// Action
		_, shown := call(t, fakes, token, http.MethodGet, commit, nil)
		_, diff := call(t, fakes, token, http.MethodGet, commit+"/diff", nil)

		// Assert
		require.Contains(t, shown, `"parent_ids":["c0"]`)
		var files []struct {
			NewPath string `json:"new_path"`
			Diff    string `json:"diff"`
		}
		require.NoError(t, json.Unmarshal([]byte(diff), &files))
		require.Len(t, files, 1)
		require.Equal(t, "app.env", files[0].NewPath)
		require.Equal(t, "@@ -0,0 +1,2 @@\n+A=1\n+B=2\n", files[0].Diff)
	})
}
