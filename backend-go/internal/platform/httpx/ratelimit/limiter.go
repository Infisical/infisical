package ratelimit

import (
	"context"
	"math"
	"net/http"
	"strconv"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/reqctx"
	"github.com/infisical/api/internal/platform/httpx/route"
)

const (
	keyNamespace = "fastify-rate-limit-"
	globalMax    = 600
)

// Deps are the Limiter's dependencies.
type Deps struct {
	// Enabled is true on Infisical Cloud in production. Elsewhere nothing is limited.
	Enabled bool
	Counter Counter
	// PlanLimits returns the limits of an organization's plan.
	PlanLimits func(ctx context.Context, orgID string) (PlanLimits, error)
	WriteError func(http.ResponseWriter, *http.Request, error)
}

type Limiter struct{ deps Deps }

func New(deps Deps) *Limiter { return &Limiter{deps: deps} }

func (l *Limiter) Enabled() bool { return l.deps.Enabled }

// plan returns the plan of the request's organization, once per request, and
// the zero PlanLimits for a request without an organization.
func (l *Limiter) plan(ctx context.Context) (PlanLimits, error) {
	identity, err := auth.IdentityFromContext(ctx)
	if err != nil || identity.OrgID == uuid.Nil {
		return PlanLimits{}, nil //nolint:nilerr // an unauthenticated request has no plan; that is not a failure
	}
	orgID := identity.OrgID.String()
	return reqctx.Memoize(ctx, "rate-limit:plan:"+orgID, func(ctx context.Context) (PlanLimits, error) {
		return l.deps.PlanLimits(ctx, orgID)
	})
}

// LimitsFor returns the limits of the request's actor: the defaults without an
// organization, else the defaults overlaid with the organization plan's limits.
func (l *Limiter) LimitsFor(ctx context.Context) (Limits, error) {
	plan, err := l.plan(ctx)
	if err != nil {
		return Limits{}, err
	}
	return DefaultLimits.withPlan(plan), nil
}

// PlanSlug names the plan of the request's organization for metrics, "" when unknown.
func (l *Limiter) PlanSlug(ctx context.Context) string {
	plan, err := l.plan(ctx)
	if err != nil {
		return ""
	}
	return plan.Slug
}

func tooManyRequests(retryAfterSeconds int) *errutil.Error {
	return errutil.RateLimit("Rate limit exceeded. Please try again in %d seconds", retryAfterSeconds)
}

// count increments key and writes the x-ratelimit-* headers. It reports whether the request may proceed.
func (l *Limiter) count(w http.ResponseWriter, r *http.Request, key string, limit int, window time.Duration) bool {
	total, ttl, err := l.deps.Counter.Increment(r.Context(), keyNamespace+key, 1, window)
	if err != nil {
		l.deps.WriteError(w, r, errutil.InternalServer("Failed to count the request").WithErrf("ratelimit: increment %q: %w", key, err))
		return false
	}
	ttlSeconds := int(math.Ceil(ttl.Seconds()))
	h := w.Header()
	h.Set("X-Ratelimit-Limit", strconv.Itoa(limit))
	h.Set("X-Ratelimit-Remaining", strconv.FormatInt(max(0, int64(limit)-total), 10))
	h.Set("X-Ratelimit-Reset", strconv.Itoa(ttlSeconds))
	if total <= int64(limit) {
		return true
	}
	h.Set("Retry-After", strconv.Itoa(ttlSeconds))
	l.deps.WriteError(w, r, tooManyRequests(ttlSeconds))
	return false
}

// Middleware limits a route by its bucket. It must run after authentication: the
// plan-driven limits and the actor-keyed buckets read the actor.
func (l *Limiter) Middleware(name route.RateLimit) func(http.Handler) http.Handler {
	bucket, ok := Buckets[name]
	if !ok {
		panic("ratelimit: unknown bucket " + string(name))
	}
	if !l.deps.Enabled {
		return func(next http.Handler) http.Handler { return next }
	}
	keyOf := bucket.Key
	if keyOf == nil {
		keyOf = clientIP
	}
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			limits, err := l.LimitsFor(r.Context())
			if err != nil {
				l.deps.WriteError(w, r, err)
				return
			}
			routeKey := r.Method + chi.RouteContext(r.Context()).RoutePattern() + "-"
			if !l.count(w, r, routeKey+keyOf(r), bucket.Max(r, limits), bucket.Window) {
				return
			}
			next.ServeHTTP(w, r)
		})
	}
}

// Global is the limit of requests that reach no route bucket (routes declared
// without one, and unknown URLs): 600 per minute per client IP, in one counter
// shared by all of them. Health checks are exempt.
func (l *Limiter) Global(next http.Handler) http.Handler {
	if !l.deps.Enabled {
		return next
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		url := r.URL.RequestURI()
		exempt := url == "/healthcheck" || url == "/api/status"
		if !exempt && !l.count(w, r, clientIP(r), globalMax, time.Minute) {
			return
		}
		next.ServeHTTP(w, r)
	})
}
