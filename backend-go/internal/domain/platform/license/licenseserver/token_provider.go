package licenseserver

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"time"
)

const (
	licenseLoginPath = "/api/auth/v1/license-login"
	// A token is renewed this long before it expires, so a request never carries one about to lapse.
	expiryMargin = 60 * time.Second
	// Used when the token's expiry cannot be read.
	fallbackTokenTTL = 5 * time.Minute
)

var instanceLockHints = map[string]string{
	"license_instance_mismatch": "This license is locked to another Infisical instance; contact Infisical for a new license or a lock reset.",
	"license_org_unavailable":   "This license cannot be locked to this instance's organization; contact Infisical for a new license.",
}

// selfHostedTokenProvider exchanges the instance's license key for a short-lived License Server
// token and keeps it until shortly before it expires.
type selfHostedTokenProvider struct {
	logger     *slog.Logger
	httpClient *http.Client
	serverURL  string
	licenseKey string
	// instanceOrgID names the org the license locks to; empty when the instance has none yet.
	instanceOrgID func(ctx context.Context) (string, error)
	now           func() time.Time

	mu        sync.Mutex
	token     string
	expiresAt time.Time
}

func (p *selfHostedTokenProvider) Token(ctx context.Context) (string, error) {
	p.mu.Lock()
	defer p.mu.Unlock()

	now := p.now()
	if p.token != "" && now.Before(p.expiresAt.Add(-expiryMargin)) {
		return p.token, nil
	}
	token, err := p.exchange(ctx)
	if err != nil {
		p.logger.ErrorContext(ctx, "license-client: failed to obtain a license token", "error", err)
		return "", err
	}
	p.token = token
	p.expiresAt = now.Add(fallbackTokenTTL)
	if exp, ok := readJWTExpiry(token); ok {
		p.expiresAt = exp
	}
	return token, nil
}

func (p *selfHostedTokenProvider) Invalidate() {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.token = ""
	p.expiresAt = time.Time{}
}

func (p *selfHostedTokenProvider) exchange(ctx context.Context) (string, error) {
	orgID, err := p.instanceOrgID(ctx)
	if err != nil {
		p.logger.ErrorContext(ctx, "license-client: failed to read the instance's org; exchanging without it", "error", err)
		orgID = ""
	}
	body := map[string]string{}
	if orgID != "" {
		body["org_id"] = orgID
	}
	payload, err := json.Marshal(body)
	if err != nil {
		return "", err
	}
	loginURL, err := resolveURL(p.serverURL, licenseLoginPath, nil)
	if err != nil {
		return "", err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, loginURL, bytes.NewReader(payload))
	if err != nil {
		return "", err
	}
	req.Header.Set("X-API-KEY", p.licenseKey)
	req.Header.Set("Content-Type", "application/json")
	res, err := p.httpClient.Do(req)
	if err != nil {
		return "", err
	}
	defer res.Body.Close()

	requestID := readRequestID(res)
	raw, _ := io.ReadAll(io.LimitReader(res.Body, maxResponseBytes))
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		detail := string(raw)
		for code, hint := range instanceLockHints {
			if strings.Contains(detail, code) {
				p.logger.ErrorContext(ctx, "license-client: "+hint)
				break
			}
		}
		return "", errors.New(strings.TrimSpace(errorMessage(requestID,
			fmt.Sprintf("token exchange failed [status=%d] %s", res.StatusCode, detail))))
	}
	var answer struct {
		Token string `json:"token"`
	}
	if err := json.Unmarshal(raw, &answer); err != nil || answer.Token == "" {
		return "", errors.New(errorMessage(requestID, "token exchange returned no token"))
	}
	return answer.Token, nil
}

func readJWTExpiry(token string) (time.Time, bool) {
	segments := strings.Split(token, ".")
	if len(segments) != 3 {
		return time.Time{}, false
	}
	payload, err := base64.RawURLEncoding.DecodeString(strings.TrimRight(segments[1], "="))
	if err != nil {
		return time.Time{}, false
	}
	var claims struct {
		Exp *float64 `json:"exp"`
	}
	if err := json.Unmarshal(payload, &claims); err != nil || claims.Exp == nil {
		return time.Time{}, false
	}
	return time.Unix(int64(*claims.Exp), 0), true
}
