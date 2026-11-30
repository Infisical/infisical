package jira_test

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/Infisical/infisical/tests/fakes/jira"
	"github.com/Infisical/infisical/tests/infra/fakenet"
	"github.com/stretchr/testify/require"
)

// A fake is a plain http.Handler, so it is provable without Docker.
func TestMyself(t *testing.T) {
	t.Parallel()

	// Setup
	ts := httptest.NewServer(fakenet.New(jira.Service))
	t.Cleanup(ts.Close)
	req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, ts.URL+"/rest/api/3/myself", nil)
	require.NoError(t, err)
	req.Host = jira.Service.Host()
	req.SetBasicAuth("someone@harness.test", "api-token")

	// Action
	res, err := ts.Client().Do(req)
	require.NoError(t, err)
	t.Cleanup(func() { _ = res.Body.Close() })

	// Assert
	body, err := io.ReadAll(res.Body)
	require.NoError(t, err)
	require.Equalf(t, http.StatusOK, res.StatusCode, "myself: %s", body)
	var user jira.User
	require.NoError(t, json.Unmarshal(body, &user))
	require.NotEmpty(t, user.AccountID)
}
