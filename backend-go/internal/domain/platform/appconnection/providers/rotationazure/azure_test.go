package rotationazure

import (
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/appconnection/models"
)

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestIssueInitial_VerifiesNewSecretAndDefersRevocation(t *testing.T) {
	var requests []string
	p := &provider{name: "an-app", client: &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		requests = append(requests, r.Method+" "+r.URL.Path)
		var result string
		switch len(requests) {
		case 1, 5:
			require.Equal(t, "login.microsoftonline.com", r.URL.Host)
			require.NoError(t, r.ParseForm())
			require.Equal(t, "https://graph.microsoft.com/.default", r.Form.Get("scope"))
			secret := "old-secret"
			if len(requests) == 5 {
				secret = "new-secret"
			}
			require.Equal(t, secret, r.Form.Get("client_secret"))
			result = `{"access_token":"azure-token"}`
		case 2:
			require.Equal(t, "graph.microsoft.com", r.URL.Host)
			require.Equal(t, "appId eq 'client-id'", r.URL.Query().Get("$filter"))
			result = `{"value":[{"id":"object-id"}]}`
		case 3:
			result = `{"id":"object-id"}`
		case 4:
			var body struct{ PasswordCredential map[string]string }
			require.NoError(t, json.NewDecoder(r.Body).Decode(&body))
			require.Contains(t, body.PasswordCredential["displayName"], "[1] - an-app")
			require.NotEmpty(t, body.PasswordCredential["endDateTime"])
			result = `{"keyId":"new-key","secretText":"new-secret"}`
		case 6:
			require.Equal(t, "passwordCredentials", r.URL.Query().Get("$select"))
			result = `{"passwordCredentials":[{"keyId":"old-key"}]}`
		case 7:
			var body map[string]string
			require.NoError(t, json.NewDecoder(r.Body).Decode(&body))
			require.Equal(t, "old-key", body["keyId"])
		default:
			t.Fatal("unexpected extra Azure request")
		}
		return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(result))}, nil
	})}}
	credentials := models.Credentials{"clientId": "client-id", "clientSecret": "old-secret", "tenantId": "tenant-id", "clientSecretKeyId": "old-key"}
	missingKey := models.Credentials{"clientId": "client-id", "clientSecret": "old-secret", "tenantId": "tenant-id"}
	_, err := p.IssueInitial(t.Context(), missingKey, 30)
	require.ErrorContains(t, err, "Client Secret Key ID is required")
	require.Empty(t, requests)
	result, err := p.IssueInitial(t.Context(), credentials, 30)
	require.NoError(t, err)
	require.Equal(t, "new-secret", result.Credentials["clientSecret"])
	require.Equal(t, "old-secret", credentials["clientSecret"])
	require.JSONEq(t, `{"objectId":"object-id"}`, string(result.Config))
	require.Empty(t, result.Generated[1])
	require.Len(t, requests, 5)
	require.NoError(t, result.AfterCommit(t.Context()))
	require.Equal(t, []string{
		"POST /tenant-id/oauth2/v2.0/token", "GET /v1.0/applications", "GET /v1.0/applications/object-id",
		"POST /v1.0/applications/object-id/addPassword", "POST /tenant-id/oauth2/v2.0/token",
		"GET /v1.0/applications/object-id", "POST /v1.0/applications/object-id/removePassword",
	}, requests)
}

func TestIssue_RejectsMissingAzureSecret(t *testing.T) {
	p := &provider{client: &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		body := `{"keyId":"incomplete"}`
		if r.URL.Host == "login.microsoftonline.com" {
			body = `{"access_token":"azure-token"}`
		}
		return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(body))}, nil
	})}}
	issued, credentials, err := p.Issue(t.Context(), json.RawMessage(`{"objectId":"object-id"}`),
		models.Credentials{"clientId": "client-id", "clientSecret": "secret", "tenantId": "tenant-id"}, 30, 1)
	require.ErrorContains(t, err, "missing secretText or keyId")
	require.Nil(t, issued)
	require.Nil(t, credentials)
}
