package ratelimit

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/reqctx"
	"github.com/infisical/api/internal/platform/httpx/route"
)

func writeError(w http.ResponseWriter, _ *http.Request, err error) {
	status := http.StatusInternalServerError
	var domainErr *errutil.Error
	if errors.As(err, &domainErr) {
		status = domainErr.Status
	}
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]string{"message": err.Error()})
}

type fixture struct {
	counter *MemoryCounter
	limiter *Limiter
	plans   map[string]PlanLimits
	planErr error
	served  int
}

func newFixture(enabled bool) *fixture {
	f := &fixture{counter: NewMemoryCounter(), plans: map[string]PlanLimits{}}
	f.limiter = New(Deps{
		Enabled: enabled,
		Counter: f.counter,
		PlanLimits: func(_ context.Context, orgID string) (PlanLimits, error) {
			return f.plans[orgID], f.planErr
		},
		WriteError: writeError,
	})
	return f
}

// router mounts GET and POST /api/v1/things/{id} behind bucket.
func (f *fixture) router(bucket route.RateLimit) http.Handler {
	mux := chi.NewRouter()
	handler := http.HandlerFunc(func(http.ResponseWriter, *http.Request) { f.served++ })
	mux.With(f.limiter.Middleware(bucket)).Method("GET", "/api/v1/things/{id}", handler)
	mux.With(f.limiter.Middleware(bucket)).Method("POST", "/api/v1/things/{id}", handler)
	mux.NotFound(f.limiter.Global(handler).ServeHTTP)
	return mux
}

type caller struct {
	ip    string
	orgID uuid.UUID
	actor uuid.UUID
	token string
}

func do(h http.Handler, method, target string, c caller) *httptest.ResponseRecorder {
	req := httptest.NewRequestWithContext(context.Background(), method, target, http.NoBody)
	ctx := reqctx.WithMemoizer(reqctx.WithClient(req.Context(), reqctx.Client{IP: c.ip}))
	if c.actor != uuid.Nil || c.orgID != uuid.Nil {
		ctx = auth.WithIdentity(ctx, &auth.Identity{ActorID: c.actor, OrgID: c.orgID})
	}
	if c.token != "" {
		req.Header.Set("Authorization", "Bearer "+c.token)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req.WithContext(ctx))
	return rec
}

func TestMiddleware_RefusesOverTheLimitWithHeaders(t *testing.T) {
	f := newFixture(true)
	h := f.router(BulkWriteLimit)
	c := caller{ip: "1.1.1.1"}

	for i := 1; i <= 20; i++ {
		rec := do(h, "GET", "/api/v1/things/a", c)
		require.Equal(t, http.StatusOK, rec.Code)
		require.Equal(t, "20", rec.Header().Get("X-Ratelimit-Limit"))
		require.Equal(t, 20-i, atoi(t, rec.Header().Get("X-Ratelimit-Remaining")))
		require.Equal(t, "60", rec.Header().Get("X-Ratelimit-Reset"))
	}
	rec := do(h, "GET", "/api/v1/things/b", c)
	require.Equal(t, http.StatusTooManyRequests, rec.Code)
	require.Equal(t, "60", rec.Header().Get("Retry-After"))
	require.Equal(t, "0", rec.Header().Get("X-Ratelimit-Remaining"))
	require.JSONEq(t, `{"message":"Rate limit exceeded. Please try again in 60 seconds"}`, rec.Body.String())
	require.Equal(t, 20, f.served)

	// Another method of the same path, and another caller, have their own counters.
	require.Equal(t, http.StatusOK, do(h, "POST", "/api/v1/things/a", c).Code)
	require.Equal(t, http.StatusOK, do(h, "GET", "/api/v1/things/a", caller{ip: "2.2.2.2"}).Code)
}

func atoi(t *testing.T, s string) int {
	t.Helper()
	var n int
	require.NoError(t, json.Unmarshal([]byte(s), &n))
	return n
}

func TestMiddleware_WindowResets(t *testing.T) {
	f := newFixture(true)
	now := time.Now()
	f.counter.Now = func() time.Time { return now }
	h := f.router(InvalidateCacheLimit)
	c := caller{ip: "1.1.1.1"}

	require.Equal(t, http.StatusOK, do(h, "GET", "/api/v1/things/a", c).Code)
	require.Equal(t, http.StatusOK, do(h, "GET", "/api/v1/things/a", c).Code)
	now = now.Add(30 * time.Second)
	rec := do(h, "GET", "/api/v1/things/a", c)
	require.Equal(t, http.StatusTooManyRequests, rec.Code)
	require.Equal(t, "30", rec.Header().Get("Retry-After"))
	now = now.Add(31 * time.Second)
	require.Equal(t, http.StatusOK, do(h, "GET", "/api/v1/things/a", c).Code)
}

func TestMiddleware_PlanLimitsOverrideDefaultsForOrgActors(t *testing.T) {
	f := newFixture(true)
	org := uuid.New()
	read := 3
	f.plans[org.String()] = PlanLimits{Read: &read}
	h := f.router(route.ReadLimit)

	rec := do(h, "GET", "/api/v1/things/a", caller{ip: "1.1.1.1", orgID: org, actor: uuid.New()})
	require.Equal(t, "3", rec.Header().Get("X-Ratelimit-Limit"))
	rec = do(h, "GET", "/api/v1/things/a", caller{ip: "9.9.9.9"})
	require.Equal(t, "60", rec.Header().Get("X-Ratelimit-Limit"))

	// A plan that sets no write limit keeps the default.
	rec = do(f.router(route.WriteLimit), "POST", "/api/v1/things/a", caller{ip: "1.1.1.1", orgID: org, actor: uuid.New()})
	require.Equal(t, "200", rec.Header().Get("X-Ratelimit-Limit"))
}

func TestMiddleware_KeysByTokenOrActorWhereTheBucketSaysSo(t *testing.T) {
	f := newFixture(true)
	h := f.router(route.MfaLimit)
	for range 20 {
		require.Equal(t, http.StatusOK, do(h, "POST", "/api/v1/things/a", caller{ip: "1.1.1.1", token: "tok-a"}).Code)
	}
	require.Equal(t, http.StatusTooManyRequests, do(h, "POST", "/api/v1/things/a", caller{ip: "5.5.5.5", token: "tok-a"}).Code)
	require.Equal(t, http.StatusOK, do(h, "POST", "/api/v1/things/a", caller{ip: "1.1.1.1", token: "tok-b"}).Code)

	actor := uuid.New()
	h = f.router(PamDeviceCheckLimit)
	for range 10 {
		require.Equal(t, http.StatusOK, do(h, "POST", "/api/v1/things/a", caller{ip: "1.1.1.1", actor: actor}).Code)
	}
	require.Equal(t, http.StatusTooManyRequests, do(h, "POST", "/api/v1/things/a", caller{ip: "7.7.7.7", actor: actor}).Code)
	require.Equal(t, http.StatusOK, do(h, "POST", "/api/v1/things/a", caller{ip: "1.1.1.1", actor: uuid.New()}).Code)
}

func TestMiddleware_DisabledCountsNothing(t *testing.T) {
	f := newFixture(false)
	h := f.router(InvalidateCacheLimit)
	for range 5 {
		rec := do(h, "GET", "/api/v1/things/a", caller{ip: "1.1.1.1"})
		require.Equal(t, http.StatusOK, rec.Code)
		require.Empty(t, rec.Header().Get("X-Ratelimit-Limit"))
	}
}

func TestMiddleware_CounterFailureIsAServerError(t *testing.T) {
	f := newFixture(true)
	f.counter.Err = errors.New("redis down")
	rec := do(f.router(route.ReadLimit), "GET", "/api/v1/things/a", caller{ip: "1.1.1.1"})
	require.Equal(t, http.StatusInternalServerError, rec.Code)
	require.Zero(t, f.served)
}

func TestGlobal_SharesOneCounterAndExemptsHealthChecks(t *testing.T) {
	f := newFixture(true)
	h := f.router(route.ReadLimit)
	c := caller{ip: "1.1.1.1"}
	for i := range 600 {
		target := "/a"
		if i%2 == 0 {
			target = "/b"
		}
		require.Equal(t, http.StatusOK, do(h, "GET", target, c).Code)
	}
	require.Equal(t, http.StatusTooManyRequests, do(h, "GET", "/c", c).Code)
	require.Equal(t, http.StatusOK, do(h, "GET", "/healthcheck", c).Code)
	require.Equal(t, http.StatusOK, do(h, "GET", "/api/status", c).Code)
	// Routes with a bucket are not counted against the global limit.
	require.Equal(t, http.StatusOK, do(h, "GET", "/api/v1/things/a", c).Code)
}

func TestBuckets_AgentVaultMcpEndpointCallsGetTheirOwnBucket(t *testing.T) {
	bucket := Buckets[AgentVaultCredentialRefreshSelectorLimit]
	req := httptest.NewRequestWithContext(context.Background(), "POST", "/", http.NoBody)
	req = req.WithContext(WithAgentVaultProxyID(reqctx.WithClient(req.Context(), reqctx.Client{IP: "1.1.1.1"}), "proxy-1"))
	require.Equal(t, "agent-vault-credential-refresh:proxy-1", bucket.Key(req))
	req.Header.Set(AgentVaultAccessTokenHeader, "token")
	require.Equal(t, "agent-vault-mcp-credential-refresh:proxy-1", bucket.Key(req))
	require.Equal(t, 600, bucket.Max(req, DefaultLimits))

	anonymous := httptest.NewRequestWithContext(context.Background(), "POST", "/", http.NoBody)
	anonymous = anonymous.WithContext(reqctx.WithClient(anonymous.Context(), reqctx.Client{IP: "1.1.1.1"}))
	require.Equal(t, "1.1.1.1", Buckets[AgentVaultHeartbeatLimit].Key(anonymous))
}

type memoryRootOrgCache struct {
	values map[string]string
	err    error
}

func (c *memoryRootOrgCache) Get(_ context.Context, key string) (value string, found bool, err error) {
	value, found = c.values[key]
	return value, found, c.err
}

func (c *memoryRootOrgCache) Set(_ context.Context, key string, _ time.Duration, value string) error {
	c.values[key] = value
	return c.err
}

func TestIdentityLoginLimiter_LimitsPerRootOrgToThePlanWriteLimit(t *testing.T) {
	f := newFixture(true)
	write := 2
	f.plans["root-org"] = PlanLimits{Write: &write}
	cache := &memoryRootOrgCache{values: map[string]string{}}
	lookups := 0
	login := NewIdentityLoginLimiter(IdentityLoginDeps{
		Limiter: f.limiter, Logger: slog.New(slog.NewTextHandler(io.Discard, nil)), Cache: cache,
		FindIdentityRootOrgID: func(context.Context, string) (string, error) {
			lookups++
			return "root-org", nil
		},
	})
	identityID := uuid.NewString()
	attempt := func(ip string) (*httptest.ResponseRecorder, error) {
		req := httptest.NewRequestWithContext(context.Background(), "POST", "/api/v1/auth/universal-auth/login", http.NoBody)
		req = req.WithContext(reqctx.WithClient(req.Context(), reqctx.Client{IP: ip}))
		rec := httptest.NewRecorder()
		return rec, login.Check(rec, req, identityID)
	}

	for range 2 {
		_, err := attempt("1.1.1.1")
		require.NoError(t, err)
	}
	rec, err := attempt("1.1.1.1")
	require.EqualError(t, err, "Rate limit exceeded. Please try again in 60 seconds")
	require.Equal(t, "60", rec.Header().Get("Retry-After"))
	require.Equal(t, 1, lookups, "the root organization is cached")

	_, err = attempt("2.2.2.2")
	require.NoError(t, err, "another address has its own counter")
}

func TestIdentityLoginLimiter_UnknownIdentityUsesTheDefaultAndFailuresAllow(t *testing.T) {
	f := newFixture(true)
	cache := &memoryRootOrgCache{values: map[string]string{}}
	login := NewIdentityLoginLimiter(IdentityLoginDeps{
		Limiter: f.limiter, Logger: slog.New(slog.NewTextHandler(io.Discard, nil)), Cache: cache,
		FindIdentityRootOrgID: func(context.Context, string) (string, error) { return "", errors.New("db down") },
	})
	req := httptest.NewRequestWithContext(context.Background(), "POST", "/login", http.NoBody)
	req = req.WithContext(reqctx.WithClient(req.Context(), reqctx.Client{IP: "1.1.1.1"}))

	for range 200 {
		require.NoError(t, login.Check(httptest.NewRecorder(), req, "not-a-uuid"))
	}
	require.Error(t, login.Check(httptest.NewRecorder(), req, "not-a-uuid"))
	require.EqualValues(t, 201, f.counter.Total("identity-login-rate-limit:no-org:/login:1.1.1.1"))

	f.counter.Err = errors.New("redis down")
	require.NoError(t, login.Check(httptest.NewRecorder(), req, uuid.NewString()))
}
