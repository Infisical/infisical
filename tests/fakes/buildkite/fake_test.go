package buildkite_test

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/Infisical/infisical/tests/fakes/buildkite"
	"github.com/Infisical/infisical/tests/infra/fakenet"
	"github.com/stretchr/testify/require"
)

const (
	token   = "tok-a"
	secrets = "/v2/organizations/acme/clusters/cluster-1/secrets"
)

// A fake is a plain http.Handler, so it is provable without Docker.
func newAccount(t *testing.T) (*httptest.Server, *buildkite.ControlPlane) {
	t.Helper()
	srv := fakenet.New(buildkite.Service)
	fakes := httptest.NewServer(srv)
	t.Cleanup(fakes.Close)
	admin := httptest.NewServer(srv.Admin(nil))
	t.Cleanup(admin.Close)
	require.NoError(t, fakenet.Listen(t.Context(), admin.URL, ""))
	fakenet.Track(t, admin.URL, buildkite.Service.Host(), token)
	return fakes, buildkite.Open(t, admin.URL, token)
}

func call(t *testing.T, fakes *httptest.Server, method, path string, body any) (*http.Response, string) {
	t.Helper()
	var r io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		require.NoError(t, err)
		r = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(t.Context(), method, fakes.URL+path, r)
	require.NoError(t, err)
	req.Host = buildkite.Service.Host()
	req.Header.Set("Authorization", "Bearer "+token)
	res, err := fakes.Client().Do(req)
	require.NoError(t, err)
	defer func() { _ = res.Body.Close() }()
	out, err := io.ReadAll(res.Body)
	require.NoError(t, err)
	return res, string(out)
}

func TestBuildkiteFake_Secrets(t *testing.T) {
	t.Run("should refuse a key that differs only in case from an existing one", func(t *testing.T) {
		// Setup
		fakes, bk := newAccount(t)
		bk.Seed(t, buildkite.WithCluster("acme", "cluster-1", "Default", buildkite.Secret{Key: "API_KEY", Value: "v"}))

		// Action
		res, body := call(t, fakes, http.MethodPost, secrets, map[string]string{"key": "api_key", "value": "v"})

		// Assert
		require.Equal(t, http.StatusUnprocessableEntity, res.StatusCode)
		require.Contains(t, body, "Key already_exists")
		require.Equal(t, map[string]string{"API_KEY": "v"}, bk.Secrets(t, "acme", "cluster-1"))
	})

	t.Run("should answer a blank value with a 500, as Buildkite does", func(t *testing.T) {
		// Setup
		fakes, bk := newAccount(t)
		bk.Seed(t, buildkite.WithCluster("acme", "cluster-1", "Default"))

		// Action
		res, _ := call(t, fakes, http.MethodPost, secrets, map[string]string{"key": "EMPTY", "value": ""})

		// Assert
		require.Equal(t, http.StatusInternalServerError, res.StatusCode)
		require.Empty(t, bk.Secrets(t, "acme", "cluster-1"))
	})

	t.Run("should page through secrets with a next link until the last page, without values", func(t *testing.T) {
		// Setup
		fakes, bk := newAccount(t)
		bk.Seed(t, buildkite.WithCluster("acme", "cluster-1", "Default",
			buildkite.Secret{Key: "A", Value: "v"}, buildkite.Secret{Key: "B", Value: "v"}, buildkite.Secret{Key: "C", Value: "v"}))

		// Action
		first, firstBody := call(t, fakes, http.MethodGet, secrets+"?page=1&per_page=2", nil)
		last, lastBody := call(t, fakes, http.MethodGet, secrets+"?page=2&per_page=2", nil)

		// Assert
		require.Contains(t, first.Header.Get("Link"), `rel="next"`)
		require.Equal(t, 2, strings.Count(firstBody, `"key"`))
		require.NotContains(t, firstBody, `"value"`)
		require.Empty(t, last.Header.Get("Link"))
		require.Equal(t, 1, strings.Count(lastBody, `"key"`))
	})
}
