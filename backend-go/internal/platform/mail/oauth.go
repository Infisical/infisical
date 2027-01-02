package mail

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

// OAuthConfig is the SMTP_OAUTH_* configuration. With a RefreshToken the refresh token grant is
// used (Google Workspace, delegated Microsoft 365); without one, the client credentials grant
// (Microsoft 365 app-only access).
type OAuthConfig struct {
	TokenURL     string
	ClientID     string
	ClientSecret string
	Scope        string
	RefreshToken string
}

const (
	tokenRequestTimeout  = 15 * time.Second
	tokenExpirySkew      = time.Minute
	maxErrorDetailLength = 300
)

// RefreshTokenExchanger runs exchange with the newest refresh token for a seed and keeps the token
// the provider returns in its place, one exchange at a time across all instances.
type RefreshTokenExchanger interface {
	Exchange(ctx context.Context, seed RefreshTokenSeed, exchange func(ctx context.Context, refreshToken string) (next string, err error)) error
}

// RefreshTokenSeed identifies the refresh token configured in the environment.
type RefreshTokenSeed struct {
	TokenURL     string
	ClientID     string
	RefreshToken string
}

type accessToken struct {
	value string
	// expiresAt is zero when the provider gave no lifetime; the token is then used until the SMTP
	// server refuses it.
	expiresAt time.Time
}

// OAuthTokens fetches and caches the access token an SMTPMailer signs in with.
type OAuthTokens struct {
	cfg           OAuthConfig
	refreshTokens RefreshTokenExchanger
	client        *http.Client
	now           func() time.Time

	mu      sync.Mutex
	cached  *accessToken
	fetches int
}

var _ AccessTokenSource = (*OAuthTokens)(nil)

// NewOAuthTokens needs refreshTokens only when cfg has a RefreshToken.
func NewOAuthTokens(cfg *OAuthConfig, refreshTokens RefreshTokenExchanger) *OAuthTokens {
	return &OAuthTokens{cfg: *cfg, refreshTokens: refreshTokens, client: &http.Client{Timeout: tokenRequestTimeout}, now: time.Now}
}

// AccessToken returns the cached token while it is valid. Callers that arrive while a fetch is
// running share its result instead of each spending a refresh token.
func (o *OAuthTokens) AccessToken(ctx context.Context, renew bool) (string, error) {
	o.mu.Lock()
	fetchesSeen := o.fetches
	o.mu.Unlock()

	o.mu.Lock()
	defer o.mu.Unlock()
	fetchedWhileWaiting := o.fetches != fetchesSeen
	if o.cached != nil && (fetchedWhileWaiting || (!renew && (o.cached.expiresAt.IsZero() || o.cached.expiresAt.After(o.now())))) {
		return o.cached.value, nil
	}
	token, err := o.fetch(ctx)
	if err != nil {
		return "", err
	}
	o.cached = token
	o.fetches++
	return token.value, nil
}

func (o *OAuthTokens) fetch(ctx context.Context) (*accessToken, error) {
	if o.cfg.RefreshToken == "" {
		token, _, err := o.requestToken(ctx, "")
		return token, err
	}
	var token *accessToken
	seed := RefreshTokenSeed{TokenURL: o.cfg.TokenURL, ClientID: o.cfg.ClientID, RefreshToken: o.cfg.RefreshToken}
	err := o.refreshTokens.Exchange(ctx, seed, func(ctx context.Context, refreshToken string) (string, error) {
		fetched, next, err := o.requestToken(ctx, refreshToken)
		token = fetched
		return next, err
	})
	if err != nil {
		return nil, err
	}
	return token, nil
}

// requestToken returns the access token and, when the provider rotated it, the next refresh token.
func (o *OAuthTokens) requestToken(ctx context.Context, refreshToken string) (*accessToken, string, error) {
	form := url.Values{"client_id": {o.cfg.ClientID}}
	if o.cfg.ClientSecret != "" {
		form.Set("client_secret", o.cfg.ClientSecret)
	}
	if o.cfg.Scope != "" {
		form.Set("scope", o.cfg.Scope)
	}
	if refreshToken != "" {
		form.Set("grant_type", "refresh_token")
		form.Set("refresh_token", refreshToken)
	} else {
		form.Set("grant_type", "client_credentials")
	}

	// Errors of the HTTP client carry the URL and may carry the body, so only a redacted message
	// ever leaves this function.
	prefix := "SMTP OAuth token request to " + tokenEndpointHost(o.cfg.TokenURL) + " failed"
	redact := redactor(o.cfg.ClientSecret, refreshToken)

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, o.cfg.TokenURL, strings.NewReader(form.Encode()))
	if err != nil {
		return nil, "", errors.New(prefix + ": " + redact(err.Error()))
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("Accept", "application/json")
	res, err := o.client.Do(req)
	if err != nil {
		return nil, "", errors.New(prefix + ": " + redact(err.Error()))
	}
	defer res.Body.Close() //nolint:errcheck // nothing to do about a failed close of a read body
	raw, err := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	if err != nil {
		return nil, "", errors.New(prefix + ": " + redact(err.Error()))
	}

	if res.StatusCode < 200 || res.StatusCode > 299 {
		var body struct {
			Error            any `json:"error"`
			ErrorDescription any `json:"error_description"`
		}
		_ = json.Unmarshal(raw, &body) //nolint:errcheck // a body that is not JSON just yields no detail
		parts := []string{}
		for _, part := range []any{body.Error, body.ErrorDescription} {
			if text, ok := part.(string); ok && text != "" {
				parts = append(parts, text)
			}
		}
		detail := strings.Join(parts, ": ")
		if detail == "" {
			detail = fmt.Sprintf("Request failed with status code %d", res.StatusCode)
		}
		// Redact before cutting, or a secret split by the cut would get through.
		return nil, "", fmt.Errorf("%s with status %d: %s", prefix, res.StatusCode, truncate(redact(detail), maxErrorDetailLength))
	}

	var body struct {
		AccessToken  any `json:"access_token"`
		ExpiresIn    any `json:"expires_in"`
		RefreshToken any `json:"refresh_token"`
	}
	_ = json.Unmarshal(raw, &body)        //nolint:errcheck // a body that is not JSON has no access token, reported below
	value, _ := body.AccessToken.(string) //nolint:errcheck // a non-string is treated as absent
	next, hasNext := body.RefreshToken.(string)
	lifetime, lifetimeOK := positiveSeconds(body.ExpiresIn)
	if value == "" || !lifetimeOK || (body.RefreshToken != nil && (!hasNext || next == "")) {
		return nil, "", errors.New(prefix + ": the response did not contain an access token.")
	}

	token := &accessToken{value: value}
	if lifetime > 0 {
		token.expiresAt = o.now().Add(max(lifetime-tokenExpirySkew, 0))
	}
	return token, next, nil
}

// positiveSeconds reads expires_in, which providers send as a number or a numeric string. An absent
// value is valid and gives 0.
func positiveSeconds(value any) (time.Duration, bool) {
	var seconds float64
	switch v := value.(type) {
	case nil:
		return 0, true
	case float64:
		seconds = v
	case string:
		if _, err := fmt.Sscanf(strings.TrimSpace(v), "%g", &seconds); err != nil {
			return 0, false
		}
	default:
		return 0, false
	}
	if seconds <= 0 {
		return 0, false
	}
	return time.Duration(seconds * float64(time.Second)), true
}

func tokenEndpointHost(tokenURL string) string {
	parsed, err := url.Parse(tokenURL)
	if err != nil || parsed.Host == "" {
		return "the token endpoint"
	}
	return parsed.Host
}

// redactor hides secrets a provider echoes back in its error, raw or URL-encoded.
func redactor(secrets ...string) func(string) string {
	pairs := []string{}
	for _, secret := range secrets {
		if secret == "" {
			continue
		}
		for _, form := range []string{secret, url.PathEscape(secret), url.QueryEscape(secret)} {
			pairs = append(pairs, form, "[redacted]")
		}
	}
	return strings.NewReplacer(pairs...).Replace
}

func truncate(text string, limit int) string {
	runes := []rune(text)
	if len(runes) <= limit {
		return text
	}
	return string(runes[:limit])
}
