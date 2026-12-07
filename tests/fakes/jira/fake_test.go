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

func TestIssue(t *testing.T) {
	t.Parallel()

	// Setup
	site := jira.Service.New(fakenet.Emitter{}).(*jira.Site)
	raw, err := json.Marshal(jira.Issues(jira.Issue{ID: "10001", Key: "PAY-1", Status: "Done", ProjectKey: "PAY", IssueType: "Task", Created: "2026-03-01T09:30:00.000+0000"}))
	require.NoError(t, err)
	require.NoError(t, site.Seed(raw))

	// Action
	known := httptest.NewRecorder()
	site.ServeHTTP(known, httptest.NewRequest(http.MethodGet, "/rest/api/3/issue/pay-1?fields=status", nil))
	unknown := httptest.NewRecorder()
	site.ServeHTTP(unknown, httptest.NewRequest(http.MethodGet, "/rest/api/3/issue/PAY-2", nil))

	// Assert
	require.Equalf(t, http.StatusOK, known.Code, "issue: %s", known.Body)
	require.JSONEq(t, `{"id":"10001","key":"PAY-1","fields":{"status":{"name":"Done"},"project":{"key":"PAY"},"issuetype":{"name":"Task"},"labels":[],"assignee":null,"created":"2026-03-01T09:30:00.000+0000"}}`, known.Body.String())
	require.Equal(t, http.StatusNotFound, unknown.Code)
}
