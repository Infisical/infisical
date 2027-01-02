package mail_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	"github.com/infisical/api/internal/platform/mail"
)

// tokenEndpoint answers token requests with the given status and body and records the forms sent.
type tokenEndpoint struct {
	*httptest.Server
	status int
	body   string
	forms  []url.Values
}

func startTokenEndpoint(t *testing.T, status int, body string) *tokenEndpoint {
	t.Helper()
	endpoint := &tokenEndpoint{status: status, body: body}
	endpoint.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = r.ParseForm()
		endpoint.forms = append(endpoint.forms, r.PostForm)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(endpoint.status)
		_, _ = w.Write([]byte(endpoint.body))
	}))
	t.Cleanup(endpoint.Close)
	return endpoint
}

// passThroughExchanger exchanges the seed's token and remembers what the provider rotated it to.
type passThroughExchanger struct{ kept string }

func (e *passThroughExchanger) Exchange(ctx context.Context, seed mail.RefreshTokenSeed, exchange func(context.Context, string) (string, error)) error {
	next, err := exchange(ctx, seed.RefreshToken)
	if err == nil {
		e.kept = next
	}
	return err
}

func TestOAuthTokens_ClientCredentialsGrantWithoutRefreshToken(t *testing.T) {
	endpoint := startTokenEndpoint(t, 200, `{"access_token":"at-1","expires_in":3600}`)
	tokens := mail.NewOAuthTokens(&mail.OAuthConfig{
		TokenURL: endpoint.URL, ClientID: "client", ClientSecret: "secret", Scope: "https://outlook.office365.com/.default",
	}, nil)

	for range 2 {
		token, err := tokens.AccessToken(t.Context(), false)
		if err != nil || token != "at-1" {
			t.Fatalf("got %q, %v", token, err)
		}
	}
	if len(endpoint.forms) != 1 {
		t.Fatalf("%d token requests, want the second call to reuse the token", len(endpoint.forms))
	}
	want := url.Values{
		"client_id": {"client"}, "client_secret": {"secret"},
		"scope": {"https://outlook.office365.com/.default"}, "grant_type": {"client_credentials"},
	}
	if endpoint.forms[0].Encode() != want.Encode() {
		t.Fatalf("form = %v", endpoint.forms[0])
	}
}

func TestOAuthTokens_RefreshTokenGrantKeepsARotatedRefreshToken(t *testing.T) {
	endpoint := startTokenEndpoint(t, 200, `{"access_token":"at-1","expires_in":"3600","refresh_token":"rt-2"}`)
	exchanger := &passThroughExchanger{}
	tokens := mail.NewOAuthTokens(&mail.OAuthConfig{TokenURL: endpoint.URL, ClientID: "client", RefreshToken: "rt-1"}, exchanger)

	token, err := tokens.AccessToken(t.Context(), false)
	if err != nil || token != "at-1" {
		t.Fatalf("got %q, %v", token, err)
	}
	form := endpoint.forms[0]
	if form.Get("grant_type") != "refresh_token" || form.Get("refresh_token") != "rt-1" || form.Has("client_secret") {
		t.Fatalf("form = %v", form)
	}
	if exchanger.kept != "rt-2" {
		t.Fatalf("kept %q", exchanger.kept)
	}
}

func TestOAuthTokens_RenewFetchesANewToken(t *testing.T) {
	endpoint := startTokenEndpoint(t, 200, `{"access_token":"at-1"}`)
	tokens := mail.NewOAuthTokens(&mail.OAuthConfig{TokenURL: endpoint.URL, ClientID: "client"}, nil)
	if _, err := tokens.AccessToken(t.Context(), false); err != nil {
		t.Fatal(err)
	}
	endpoint.body = `{"access_token":"at-2"}`
	token, err := tokens.AccessToken(t.Context(), true)
	if err != nil || token != "at-2" {
		t.Fatalf("got %q, %v", token, err)
	}
}

func TestOAuthTokens_ReportsTheProviderErrorWithoutTheRequestBody(t *testing.T) {
	endpoint := startTokenEndpoint(t, 400, `{"error":"invalid_grant","error_description":"Token has been expired or revoked."}`)
	tokens := mail.NewOAuthTokens(&mail.OAuthConfig{TokenURL: endpoint.URL, ClientID: "client", ClientSecret: "s3cret", RefreshToken: "rt-1"}, &passThroughExchanger{})

	_, err := tokens.AccessToken(t.Context(), false)
	host := strings.TrimPrefix(endpoint.URL, "http://")
	want := "SMTP OAuth token request to " + host + " failed with status 400: invalid_grant: Token has been expired or revoked."
	if err == nil || err.Error() != want {
		t.Fatalf("got %v", err)
	}
}

func TestOAuthTokens_RedactsACredentialTheProviderEchoesBack(t *testing.T) {
	secret := "s3cret/+ value"
	echoed := secret + " " + url.QueryEscape(secret) + " " + url.PathEscape(secret) + strings.Repeat("x", 400)
	endpoint := startTokenEndpoint(t, 401, `{"error":"invalid_client","error_description":"`+echoed+`"}`)
	tokens := mail.NewOAuthTokens(&mail.OAuthConfig{TokenURL: endpoint.URL, ClientID: "client", ClientSecret: secret}, nil)

	_, err := tokens.AccessToken(t.Context(), false)
	if err == nil {
		t.Fatal("no error")
	}
	if strings.Contains(err.Error(), "s3cret") {
		t.Fatalf("secret leaked: %v", err)
	}
	detail := err.Error()[strings.Index(err.Error(), "401: ")+len("401: "):]
	if !strings.HasPrefix(detail, "invalid_client: [redacted] [redacted] [redacted]") || len(detail) != 300 {
		t.Fatalf("detail (%d chars) = %s", len(detail), detail)
	}
}

func TestOAuthTokens_RejectsAResponseWithNoAccessToken(t *testing.T) {
	endpoint := startTokenEndpoint(t, 200, `{"token_type":"Bearer"}`)
	tokens := mail.NewOAuthTokens(&mail.OAuthConfig{TokenURL: endpoint.URL, ClientID: "client"}, nil)

	_, err := tokens.AccessToken(t.Context(), false)
	host := strings.TrimPrefix(endpoint.URL, "http://")
	if err == nil || err.Error() != "SMTP OAuth token request to "+host+" failed: the response did not contain an access token." {
		t.Fatalf("got %v", err)
	}
}
