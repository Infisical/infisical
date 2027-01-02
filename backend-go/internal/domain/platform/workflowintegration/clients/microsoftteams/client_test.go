package microsoftteams

import (
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/workflowintegration/models"
)

type transportFunc func(*http.Request) (*http.Response, error)

func (f transportFunc) RoundTrip(req *http.Request) (*http.Response, error) { return f(req) }

func testClient(f transportFunc) *Client {
	return &Client{http: &http.Client{Transport: f}, now: time.Now, logger: slog.New(slog.DiscardHandler)}
}

func respond(status int, body string) (*http.Response, error) {
	return &http.Response{StatusCode: status, Body: io.NopCloser(strings.NewReader(body))}, nil
}

func TestTeamsRefusal(t *testing.T) {
	for status, expected := range map[int]models.ChatPostFailure{
		401: models.ChatPostAuthRejected, 403: models.ChatPostAuthRejected,
		404: models.ChatPostChannelNotFound, 429: models.ChatPostRateLimited, 500: models.ChatPostOther,
	} {
		require.Equal(t, &models.ChatPostRefusal{Failure: expected, ProviderError: fmt.Sprint(status)}, postRefusal(&httpError{status}))
	}
	require.Equal(t, &models.ChatPostRefusal{Failure: models.ChatPostUnreachable}, postRefusal(&requestError{errors.New("network failed")}))
	require.Nil(t, postRefusal(nil))
}

func TestTeamsTenantConsent(t *testing.T) {
	require.True(t, checkTenantOfTokens("tenant", "tenant", "tenant").Verified)
	require.Equal(t, TenantConsent{Reason: "tenant-mismatch", Token: "application", IssuedByTenantID: "other"}, checkTenantOfTokens("tenant", "other", "other"))
	require.Equal(t, TenantConsent{Reason: "tenant-mismatch", Token: "authorization", IssuedByTenantID: "other"}, checkTenantOfTokens("tenant", "tenant", "other"))
	c := testClient(func(req *http.Request) (*http.Response, error) {
		require.Equal(t, "login.microsoftonline.com", req.URL.Host)
		require.NoError(t, req.ParseForm())
		require.Equal(t, "client_credentials", req.Form.Get("grant_type"))
		return respond(400, `{"error_description":"AADSTS65001: consent missing"}`)
	})
	consent, err := c.VerifyTenantConsent(t.Context(), Credentials{AppID: "app"}, "tenant", "code", "https://example.org")
	require.NoError(t, err)
	require.Equal(t, TenantConsent{Reason: "consent-required"}, consent)
}

func TestTeamsGraphPagination(t *testing.T) {
	for _, test := range []struct{ name, cursor, expected string }{
		{"matching app on next page", graphOrigin + "/next", "app-id"},
		{"empty catalog", "", ""},
		{"reject another origin", "https://example.org/next", ""},
	} {
		t.Run(test.name, func(t *testing.T) {
			paths := []string{}
			c := testClient(func(req *http.Request) (*http.Response, error) {
				require.Equal(t, "Bearer token", req.Header.Get("Authorization"))
				require.Equal(t, "graph.microsoft.com", req.URL.Host)
				paths = append(paths, req.URL.Path)
				if req.URL.Path == "/next" {
					return respond(200, `{"value":[{"id":"app-id","externalId":"bot-id"}]}`)
				}
				return respond(200, fmt.Sprintf(`{"value":[],"@odata.nextLink":%q}`, test.cursor))
			})
			require.Equal(t, test.expected, c.FindInstalledApp(t.Context(), "token", "bot-id"))
			if test.expected != "" {
				require.Len(t, paths, 2)
			} else {
				require.Len(t, paths, 1)
			}
		})
	}
}

func TestTeamsCardAndTokenRequests(t *testing.T) {
	c := testClient(func(req *http.Request) (*http.Response, error) {
		switch req.URL.Host {
		case "login.microsoftonline.com":
			require.Contains(t, req.URL.Path, "/botframework.com/")
			require.NoError(t, req.ParseForm())
			require.Equal(t, "https://api.botframework.com/.default", req.Form.Get("scope"))
			return respond(200, `{"access_token":"bot-token","expires_in":300}`)
		case "smba.trafficmanager.net":
			require.Equal(t, "Bearer bot-token", req.Header.Get("Authorization"))
			body, err := io.ReadAll(req.Body)
			require.NoError(t, err)
			require.JSONEq(t, `{"type":"message","attachments":[{"contentType":"application/vnd.microsoft.card.adaptive","content":{"type":"AdaptiveCard"}}],"conversation":{"id":"channel","isGroup":true},"channelData":{"channel":{"id":"channel"},"team":{"id":"team"}}}`, string(body))
			return respond(201, `{}`)
		default:
			t.Fatalf("unexpected endpoint %s", req.URL.Host)
			return nil, nil
		}
	})
	token, err := c.IssueToken(t.Context(), Credentials{AppID: "app"}, "tenant", models.MicrosoftTeamsTokenBotFramework)
	require.NoError(t, err)
	require.Nil(t, c.SendChannelCard(t.Context(), token.AccessToken, "team", "channel", map[string]any{"type": "AdaptiveCard"}))
}
