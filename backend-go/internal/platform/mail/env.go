package mail

import (
	"errors"
	"fmt"
	"net/url"
	"strings"
)

// Env is the SMTP configuration that selects OAuth sign-in, as read from the environment.
type Env struct {
	Username string
	Password string
	OAuth    OAuthConfig
}

// UsesOAuth reports whether SMTP signs in with XOAUTH2 instead of a password.
func (e *Env) UsesOAuth() bool { return e.OAuth.TokenURL != "" && e.OAuth.ClientID != "" }

// Validate rejects a half-set SMTP_OAUTH_* group, which would otherwise only show up as emails
// that never send. Setting any SMTP_OAUTH_* variable switches SMTP from password sign-in to OAuth.
func (e *Env) Validate() error {
	oauth := e.OAuth
	var issues []error
	fail := func(key, format string, args ...any) {
		issues = append(issues, fmt.Errorf("%s: %s", key, fmt.Sprintf(format, args...)))
	}
	tooLong := func(key, value string, limit int) {
		if len(value) > limit {
			fail(key, "String must contain at most %d character(s)", limit)
		}
	}

	tooLong("SMTP_OAUTH_TOKEN_URL", oauth.TokenURL, 2048)
	if oauth.TokenURL != "" {
		if parsed, err := url.Parse(oauth.TokenURL); err != nil || parsed.Scheme == "" {
			fail("SMTP_OAUTH_TOKEN_URL", "Invalid url")
		}
		if !strings.HasPrefix(oauth.TokenURL, "https://") {
			fail("SMTP_OAUTH_TOKEN_URL", "Must be an https:// URL")
		}
	}
	tooLong("SMTP_OAUTH_CLIENT_ID", oauth.ClientID, 512)
	tooLong("SMTP_OAUTH_CLIENT_SECRET", oauth.ClientSecret, 4096)
	tooLong("SMTP_OAUTH_SCOPE", oauth.Scope, 2048)
	tooLong("SMTP_OAUTH_REFRESH_TOKEN", oauth.RefreshToken, 8192)

	anyOAuth := oauth.TokenURL != "" || oauth.ClientID != "" || oauth.ClientSecret != "" || oauth.Scope != "" ||
		oauth.RefreshToken != ""
	if anyOAuth {
		required := []struct{ key, value string }{
			{"SMTP_OAUTH_TOKEN_URL", oauth.TokenURL},
			{"SMTP_OAUTH_CLIENT_ID", oauth.ClientID},
			{"SMTP_USERNAME", e.Username},
		}
		for _, variable := range required {
			if variable.value == "" {
				fail(variable.key, "%s must be set to use OAuth for SMTP.", variable.key)
			}
		}
		if oauth.RefreshToken == "" && oauth.ClientSecret == "" {
			fail("SMTP_OAUTH_CLIENT_SECRET",
				"SMTP_OAUTH_CLIENT_SECRET must be set when SMTP_OAUTH_REFRESH_TOKEN is not, because the client credentials grant requires it.")
		}
		if e.Password != "" {
			fail("SMTP_PASSWORD", "SMTP_PASSWORD must not be set together with the SMTP_OAUTH_* variables. Remove one.")
		}
	}
	return errors.Join(issues...)
}
