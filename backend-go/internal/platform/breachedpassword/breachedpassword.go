// Package breachedpassword checks a password against the Have I Been Pwned breach list using its
// k-anonymity range API: only the first five hex characters of the password's SHA-1 leave the
// process, and the rest is compared here.
package breachedpassword

import (
	"context"
	"crypto/sha1" //nolint:gosec // the Have I Been Pwned API is keyed by SHA-1; nothing is protected by it
	"encoding/hex"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/infisical/api/internal/platform/config"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpclient"
)

const (
	rangeURL       = "https://api.pwnedpasswords.com/range"
	requestTimeout = 3 * time.Second

	// ErrorName is matched by the web app.
	ErrorName = "BREACHED_PASSWORD"
	Message   = "This password has appeared in a known data breach. Choose a different password."
)

// HTTPClient is the part of httpclient.Client the checker uses.
type HTTPClient interface {
	Do(ctx context.Context, req *httpclient.Request) (*httpclient.Response, error)
}

type Checker struct {
	logger  *slog.Logger
	http    HTTPClient
	enabled bool
	baseURL string
}

// Enabled follows BREACHED_PASSWORD_CHECK_ENABLED when set. Unset, the check is on for Cloud and
// Dedicated and off for self-hosted instances, which may have no outbound access.
func Enabled(cfg *config.Config) bool {
	if cfg.BreachedPasswordCheckEnabled != nil {
		return *cfg.BreachedPasswordCheckEnabled
	}
	return cfg.IsCloud || cfg.InfisicalDedicated
}

func NewChecker(logger *slog.Logger, client HTTPClient, enabled bool) *Checker {
	return &Checker{logger: logger, http: client, enabled: enabled, baseURL: rangeURL}
}

// IsBreached fails open: a lookup that errors must not block a password change.
func (c *Checker) IsBreached(ctx context.Context, password string) bool {
	if !c.enabled {
		return false
	}
	sum := sha1.Sum([]byte(password)) //nolint:gosec // see the import
	hash := strings.ToUpper(hex.EncodeToString(sum[:]))
	prefix, suffix := hash[:5], hash[5:]

	ctx, cancel := context.WithTimeout(ctx, requestTimeout)
	defer cancel()
	res, err := c.http.Do(ctx, &httpclient.Request{
		URL: c.baseURL + "/" + prefix,
		// Padding makes every response the same size, so its length says nothing about the prefix.
		Header: http.Header{"Add-Padding": {"true"}},
		// The client's backoff would outlast the deadline.
		NoRetry: true,
	})
	if err != nil || res.StatusCode < 200 || res.StatusCode >= 300 {
		attrs := []any{slog.Any("error", err)}
		if res != nil {
			attrs = append(attrs, slog.Int("status", res.StatusCode))
		}
		c.logger.WarnContext(ctx, "isPasswordBreached: Have I Been Pwned lookup failed, skipping breach check", attrs...)
		return false
	}

	for _, line := range strings.Split(strings.ToUpper(string(res.Body)), "\n") {
		candidate, count, _ := strings.Cut(strings.TrimSpace(line), ":")
		// Padding records carry a zero count.
		if candidate == suffix && count != "0" {
			return true
		}
	}
	return false
}

func NewError() *errutil.Error {
	return errutil.BadRequest("%s", Message).WithName(ErrorName)
}

// Check returns the named 400 the web app recognizes when the password is in the breach list.
func (c *Checker) Check(ctx context.Context, password string) error {
	if c.IsBreached(ctx, password) {
		return NewError()
	}
	return nil
}
