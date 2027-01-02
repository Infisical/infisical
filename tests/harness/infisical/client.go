package infisical

import (
	"context"
	"fmt"
	"net/http"

	"github.com/Infisical/infisical/tests/clients/api"
)

// userAgent is sent on every request.
//
// Not cosmetic: completeAccount rejects a request without one, so a missing header
// surfaces as an opaque 500 from a route that looks unrelated to headers.
const userAgent = "infisical-harness"

// NewClient builds an API client for one principal.
//
// Every call the harness makes goes through this, including its own bootstrap. There
// is no hand-written HTTP path: a route the generated client cannot reach is a route
// missing an operationId, and the fix is upstream in the router rather than an
// escape hatch here.
func NewClient(baseURL string, opts ...api.ClientOption) (*api.ClientWithResponses, error) {
	opts = append([]api.ClientOption{
		api.WithRequestEditorFn(func(_ context.Context, req *http.Request) error {
			req.Header.Set("User-Agent", userAgent)
			return nil
		}),
	}, opts...)

	c, err := api.NewClientWithResponses(baseURL, opts...)
	if err != nil {
		return nil, fmt.Errorf("infisical: building API client for %s: %w", baseURL, err)
	}
	return c, nil
}

// ForwardedFor gives a caller its own source address.
//
// The suites run with rate limiting off (RATE_LIMIT_ENABLED in infisical.go), except
// suitesisolated/ratelimits. There, calls that carry no token (sign-up, login) are
// counted per req.realIp, so a suite running in parallel from one address would burn
// through authRateLimit's 60 per minute in seconds.
//
// Absent TRUSTED_PROXY_CIDRS, fastifyIp runs in legacy mode where the first matching
// forwarded header wins verbatim, so a per-tenant address gives each tenant its own
// count and the headroom scales with parallelism instead of being a fixed ceiling.
//
// This is the one place the harness leans on a behaviour a reimplementation might not
// share. If it stops being honoured the limits collapse back to per-process, which is
// slow and flaky rather than wrong, and the fallback is raising them through the
// super-admin API.
func ForwardedFor(ip string) api.ClientOption {
	return api.WithRequestEditorFn(func(_ context.Context, req *http.Request) error {
		req.Header.Set("X-Forwarded-For", ip)
		return nil
	})
}

// BearerAuth attaches a token to every request.
func BearerAuth(token string) api.ClientOption {
	return api.WithRequestEditorFn(func(_ context.Context, req *http.Request) error {
		req.Header.Set("Authorization", "Bearer "+token)
		return nil
	})
}

// NoRedirects hands back a redirect as the response instead of following it, so the
// caller can read its Location and Set-Cookie.
func NoRedirects() api.ClientOption {
	return api.WithHTTPClient(&http.Client{
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	})
}

// apiError renders a non-2xx response in a form worth reading.
//
// The generated client surfaces a status and a raw body; without this, a failure
// reads as "expected 200, got 400" with the reason left in a byte slice nobody prints.
func apiError(what string, status int, body []byte) error {
	const max = 400
	msg := string(body)
	if len(msg) > max {
		msg = msg[:max] + "..."
	}
	return fmt.Errorf("infisical: %s returned %d: %s", what, status, msg)
}
