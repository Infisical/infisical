package slack

import (
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

func TestOAuthInstall_ExchangesOnlyValidFreshState(t *testing.T) {
	const redirect = "https://app.example.com/api/v1/workflow-integrations/slack/oauth_redirect"
	credentials := Credentials{ClientID: "test client", ClientSecret: "test secret"}
	client := testClient(t, func(w http.ResponseWriter, r *http.Request) {
		var response string
		switch r.URL.Path {
		case "/oauth.v2.access":
			if r.FormValue("redirect_uri") != redirect || r.FormValue("code") != "test code" ||
				r.FormValue("client_id") != credentials.ClientID || r.FormValue("client_secret") != credentials.ClientSecret {
				t.Error("unexpected Slack OAuth exchange")
			}
			response = `{"ok":true,"app_id":"A1","access_token":"test token","scope":"chat:write,commands","bot_user_id":"U2","authed_user":{"id":"U1"},"team":{"id":"T1","name":"Workspace"}}`
		case "/auth.test":
			if r.Header.Get("Authorization") != "Bearer test token" {
				t.Error("missing bot authorization")
			}
			response = `{"ok":true,"bot_id":"B1"}`
		default:
			t.Errorf("unexpected Slack API path %s", r.URL.Path)
		}
		if _, err := fmt.Fprint(w, response); err != nil {
			t.Error(err)
		}
	})
	now := time.Unix(1800000000, 0)
	client.now = func() time.Time { return now }
	meta := `{"slug":"alerts","orgId":"test-org"}`
	raw, err := client.GenerateInstallURL(credentials, InstallOptions{Scopes: []string{"chat:write", "commands"}, Metadata: meta, RedirectURI: redirect})
	require.NoError(t, err)
	u, err := url.Parse(raw)
	require.NoError(t, err)
	require.Equal(t, "slack.com", u.Host)
	require.Equal(t, "/oauth/v2/authorize", u.Path)
	require.Equal(t, credentials.ClientID, u.Query().Get("client_id"))
	require.Equal(t, redirect, u.Query().Get("redirect_uri"))
	require.Equal(t, "chat:write,commands", u.Query().Get("scope"))
	state := u.Query().Get("state")
	require.NotEmpty(t, state)
	install, err := client.ExchangeInstall(t.Context(), credentials, "test code", state)
	require.NoError(t, err)
	require.Equal(t, Installation{
		Metadata: meta, TeamID: "T1", TeamName: "Workspace", SlackAppID: "A1", SlackUserID: "U1",
		BotAccessToken: "test token", SlackBotID: "B1", SlackBotUserID: "U2", BotScopes: []string{"chat:write", "commands"},
	}, install)

	for _, tc := range []struct{ code, state, message string }{
		{"", state, "did not include code and state"},
		{"test code", "", "did not include code and state"},
		{"test code", strings.Replace(state, ".", ".A", 1), "verify Slack OAuth state"},
	} {
		_, err := client.ExchangeInstall(t.Context(), credentials, tc.code, tc.state)
		require.ErrorContains(t, err, tc.message)
	}
	now = now.Add(601 * time.Second)
	_, err = client.ExchangeInstall(t.Context(), credentials, "test code", state)
	require.ErrorContains(t, err, "state expired")
}
