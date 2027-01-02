package mail_test

import (
	"strings"
	"testing"

	"github.com/infisical/api/internal/platform/mail"
)

func TestEnvValidate(t *testing.T) {
	clientCredentials := mail.OAuthConfig{TokenURL: "https://login.example.com/token", ClientID: "client", ClientSecret: "secret"}
	refreshGrant := mail.OAuthConfig{TokenURL: "https://login.example.com/token", ClientID: "client", RefreshToken: "refresh"}
	tests := []struct {
		name string
		env  mail.Env
		// want lists a fragment of every expected issue; empty means valid.
		want []string
	}{
		{name: "password sign-in", env: mail.Env{Username: "user", Password: "pass"}},
		{name: "no sign-in", env: mail.Env{}},
		{name: "client credentials grant", env: mail.Env{Username: "user", OAuth: clientCredentials}},
		{name: "refresh token grant without client secret", env: mail.Env{Username: "user", OAuth: refreshGrant}},
		{
			name: "only a scope",
			env:  mail.Env{OAuth: mail.OAuthConfig{Scope: "mail.send"}},
			want: []string{
				"SMTP_OAUTH_TOKEN_URL must be set to use OAuth for SMTP.",
				"SMTP_OAUTH_CLIENT_ID must be set to use OAuth for SMTP.",
				"SMTP_USERNAME must be set to use OAuth for SMTP.",
				"SMTP_OAUTH_CLIENT_SECRET must be set when SMTP_OAUTH_REFRESH_TOKEN is not, because the client credentials grant requires it.",
			},
		},
		{
			name: "password together with OAuth",
			env:  mail.Env{Username: "user", Password: "pass", OAuth: clientCredentials},
			want: []string{"SMTP_PASSWORD must not be set together with the SMTP_OAUTH_* variables. Remove one."},
		},
		{
			name: "token URL over http",
			env: mail.Env{Username: "user", OAuth: mail.OAuthConfig{
				TokenURL: "http://login.example.com/token", ClientID: "client", ClientSecret: "secret",
			}},
			want: []string{"SMTP_OAUTH_TOKEN_URL: Must be an https:// URL"},
		},
		{
			name: "token URL that is not a URL",
			env:  mail.Env{Username: "user", OAuth: mail.OAuthConfig{TokenURL: "token", ClientID: "client", ClientSecret: "secret"}},
			want: []string{"SMTP_OAUTH_TOKEN_URL: Invalid url", "SMTP_OAUTH_TOKEN_URL: Must be an https:// URL"},
		},
		{
			name: "client id too long",
			env: mail.Env{Username: "user", OAuth: mail.OAuthConfig{
				TokenURL: "https://login.example.com/token", ClientID: strings.Repeat("c", 513), ClientSecret: "secret",
			}},
			want: []string{"SMTP_OAUTH_CLIENT_ID: String must contain at most 512 character(s)"},
		},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			err := test.env.Validate()
			if len(test.want) == 0 {
				if err != nil {
					t.Fatalf("unexpected error: %v", err)
				}
				return
			}
			if err == nil {
				t.Fatal("accepted an invalid configuration")
			}
			issues := strings.Split(err.Error(), "\n")
			if len(issues) != len(test.want) {
				t.Fatalf("issues = %q, want %d", issues, len(test.want))
			}
			for _, fragment := range test.want {
				if !strings.Contains(err.Error(), fragment) {
					t.Errorf("issues = %q, missing %q", issues, fragment)
				}
			}
		})
	}
}

func TestEnvUsesOAuth(t *testing.T) {
	if (&mail.Env{Username: "user", Password: "pass"}).UsesOAuth() {
		t.Fatal("password sign-in reported as OAuth")
	}
	if !(&mail.Env{OAuth: mail.OAuthConfig{TokenURL: "https://login.example.com/token", ClientID: "client"}}).UsesOAuth() {
		t.Fatal("token URL and client id did not select OAuth")
	}
}
