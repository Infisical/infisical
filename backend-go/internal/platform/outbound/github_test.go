package outbound_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/platform/outbound"
)

func TestSelectGitHubLoginEmail_PrefersPrimaryVerified(t *testing.T) {
	got, ok := outbound.SelectGitHubLoginEmail([]outbound.GitHubEmail{
		{Email: "verified@example.com", Verified: true},
		{Email: "primary@example.com", Primary: true, Verified: true},
	})
	require.True(t, ok)
	assert.Equal(t, outbound.GitHubLoginEmail{Email: "primary@example.com", VerifiedByProvider: true}, got)
}

func TestSelectGitHubLoginEmail_FallsBackToAnyVerified(t *testing.T) {
	got, ok := outbound.SelectGitHubLoginEmail([]outbound.GitHubEmail{
		{Email: "primary@example.com", Primary: true},
		{Email: "verified@example.com", Verified: true},
	})
	require.True(t, ok)
	assert.Equal(t, outbound.GitHubLoginEmail{Email: "verified@example.com", VerifiedByProvider: true}, got)
}

func TestSelectGitHubLoginEmail_FallsBackToUnverifiedPrimary(t *testing.T) {
	got, ok := outbound.SelectGitHubLoginEmail([]outbound.GitHubEmail{
		{Email: "primary@example.com", Primary: true},
		{Email: "other@example.com"},
	})
	require.True(t, ok)
	assert.Equal(t, outbound.GitHubLoginEmail{Email: "primary@example.com", VerifiedByProvider: false}, got)
}

func TestSelectGitHubLoginEmail_NoUsableEmail(t *testing.T) {
	_, ok := outbound.SelectGitHubLoginEmail(nil)
	assert.False(t, ok)
	_, ok = outbound.SelectGitHubLoginEmail([]outbound.GitHubEmail{{Email: "other@example.com"}})
	assert.False(t, ok)
}

func TestGitHub_SendsBearerTokenAndDecodes(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer token-1" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		switch r.URL.Path {
		case "/user":
			_, _ = w.Write([]byte(`{"id":7,"login":"octo","name":"Octo Cat"}`))
		case "/user/emails":
			_, _ = w.Write([]byte(`[{"email":"a@example.com","primary":true,"verified":true,"visibility":null}]`))
		}
	}))
	defer server.Close()
	github := outbound.NewGitHub(server.Client()).WithBaseURL(server.URL)

	user, err := github.User(context.Background(), "token-1")
	require.NoError(t, err)
	assert.Equal(t, outbound.GitHubUser{ID: 7, Login: "octo", Name: "Octo Cat"}, *user)

	emails, err := github.Emails(context.Background(), "token-1")
	require.NoError(t, err)
	assert.Equal(t, []outbound.GitHubEmail{{Email: "a@example.com", Primary: true, Verified: true}}, emails)

	_, err = github.User(context.Background(), "wrong")
	require.ErrorContains(t, err, "status 401")
}
