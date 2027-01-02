package ratelimit

import (
	"context"
	"log/slog"
	"math"
	"net/http"
	"strconv"
	"sync"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
)

const (
	identityLoginWindow      = time.Minute
	noOrgScope               = "no-org"
	rootOrgCacheTTL          = 10 * time.Minute
	rootOrgNotFoundCacheTTL  = time.Minute
	failureLogInterval       = 10 * time.Second
	identityLoginRootOrgKey  = "identity-login-root-org:"
	identityLoginCounterName = "identity-login-rate-limit:"
)

// RootOrgCache remembers which root organization an identity belongs to. Get
// reports found=false when nothing is cached; a cached empty value means "no organization".
type RootOrgCache interface {
	Get(ctx context.Context, key string) (value string, found bool, err error)
	Set(ctx context.Context, key string, ttl time.Duration, value string) error
}

// IdentityLoginDeps are the IdentityLoginLimiter's dependencies.
type IdentityLoginDeps struct {
	Limiter *Limiter
	Logger  *slog.Logger
	Cache   RootOrgCache
	// FindIdentityRootOrgID returns the root organization of the identity's organization, "" when there is none.
	FindIdentityRootOrgID func(ctx context.Context, identityID string) (string, error)
}

// IdentityLoginLimiter limits unauthenticated machine identity logins per root
// organization, route and client IP, to the write limit of the organization's plan.
// A login route calls Check once it knows the identity, after the per-IP
// IdentityLoginLimit bucket. Lookup and counter failures let the login through.
type IdentityLoginLimiter struct {
	deps IdentityLoginDeps

	mu            sync.Mutex
	lastFailureAt time.Time
}

func NewIdentityLoginLimiter(deps IdentityLoginDeps) *IdentityLoginLimiter {
	return &IdentityLoginLimiter{deps: deps}
}

func (l *IdentityLoginLimiter) logFailure(ctx context.Context, err error, step, identityID string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if time.Since(l.lastFailureAt) <= failureLogInterval {
		return
	}
	l.lastFailureAt = time.Now()
	l.deps.Logger.WarnContext(ctx, "identityLoginRateLimit: failed to "+step, slog.String("identityId", identityID), slog.Any("error", err))
}

func (l *IdentityLoginLimiter) findRootOrgID(ctx context.Context, identityID string) (string, error) {
	if parsed, err := uuid.Parse(identityID); err != nil || parsed.Version() != 4 {
		return "", nil //nolint:nilerr // an id that cannot name an identity has no organization to limit
	}
	cacheKey := identityLoginRootOrgKey + identityID
	cached, found, err := l.deps.Cache.Get(ctx, cacheKey)
	if err != nil {
		return "", err
	}
	if found {
		return cached, nil
	}
	rootOrgID, err := l.deps.FindIdentityRootOrgID(ctx, identityID)
	if err != nil {
		return "", err
	}
	ttl := rootOrgCacheTTL
	if rootOrgID == "" {
		ttl = rootOrgNotFoundCacheTTL
	}
	if err := l.deps.Cache.Set(ctx, cacheKey, ttl, rootOrgID); err != nil {
		return "", err
	}
	return rootOrgID, nil
}

func (l *IdentityLoginLimiter) resolveLimit(ctx context.Context, identityID string) (scope string, limit int) {
	rootOrgID, err := l.findRootOrgID(ctx, identityID)
	if err == nil && rootOrgID != "" {
		var plan PlanLimits
		if plan, err = l.deps.Limiter.deps.PlanLimits(ctx, rootOrgID); err == nil {
			return rootOrgID, DefaultLimits.withPlan(plan).Write
		}
	}
	if err != nil {
		l.logFailure(ctx, err, "resolve the organization's limit", identityID)
	}
	return noOrgScope, DefaultLimits.Write
}

// Check counts one login attempt for identityID. Over the limit it sets
// Retry-After on w and returns the RateLimitError for the handler to return.
func (l *IdentityLoginLimiter) Check(w http.ResponseWriter, r *http.Request, identityID string) error {
	if !l.deps.Limiter.Enabled() {
		return nil
	}
	ctx := r.Context()
	scope, limit := l.resolveLimit(ctx, identityID)

	routeURL := r.URL.RequestURI()
	if rctx := chi.RouteContext(ctx); rctx != nil && rctx.RoutePattern() != "" {
		routeURL = rctx.RoutePattern()
	}
	key := identityLoginCounterName + scope + ":" + routeURL + ":" + clientIP(r)

	total, ttl, err := l.deps.Limiter.deps.Counter.Increment(ctx, key, 1, identityLoginWindow)
	if err != nil {
		l.logFailure(ctx, err, "count the login", identityID)
		return nil
	}
	if total <= int64(limit) {
		return nil
	}
	retryAfter := max(1, int(math.Ceil(ttl.Seconds())))
	w.Header().Set("Retry-After", strconv.Itoa(retryAfter))
	return tooManyRequests(retryAfter)
}
