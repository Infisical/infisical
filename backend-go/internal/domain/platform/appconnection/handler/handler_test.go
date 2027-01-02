package handler

import (
	"context"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	_ "github.com/infisical/api/internal/domain/platform/appconnection/providers/adcs"
	_ "github.com/infisical/api/internal/domain/platform/appconnection/providers/anthropic"
	_ "github.com/infisical/api/internal/domain/platform/appconnection/providers/aws"
	_ "github.com/infisical/api/internal/domain/platform/appconnection/providers/azureadcs"
	_ "github.com/infisical/api/internal/domain/platform/appconnection/providers/azureappconfiguration"
	_ "github.com/infisical/api/internal/domain/platform/appconnection/providers/azureclientsecrets"
	_ "github.com/infisical/api/internal/domain/platform/appconnection/providers/azuredevops"
	_ "github.com/infisical/api/internal/domain/platform/appconnection/providers/azuredns"
	_ "github.com/infisical/api/internal/domain/platform/appconnection/providers/azureentraid"
	_ "github.com/infisical/api/internal/domain/platform/appconnection/providers/azurekeyvault"
	_ "github.com/infisical/api/internal/domain/platform/appconnection/providers/bitbucket"
	_ "github.com/infisical/api/internal/domain/platform/appconnection/providers/circleci"
	_ "github.com/infisical/api/internal/domain/platform/appconnection/providers/cloudflare"
	_ "github.com/infisical/api/internal/domain/platform/appconnection/providers/digitalocean"
	_ "github.com/infisical/api/internal/domain/platform/appconnection/providers/externalinfisical"
	_ "github.com/infisical/api/internal/domain/platform/appconnection/providers/fireworks"
	_ "github.com/infisical/api/internal/domain/platform/appconnection/providers/flyio"
	_ "github.com/infisical/api/internal/domain/platform/appconnection/providers/gcp"
	_ "github.com/infisical/api/internal/domain/platform/appconnection/providers/github"
	_ "github.com/infisical/api/internal/domain/platform/appconnection/providers/githubradar"
	_ "github.com/infisical/api/internal/domain/platform/appconnection/providers/gitlab"
	_ "github.com/infisical/api/internal/domain/platform/appconnection/providers/onepassword"
	"github.com/infisical/api/internal/domain/platform/appconnection/providers/rotationazure"
	"github.com/infisical/api/internal/domain/platform/appconnection/registry"
	"github.com/infisical/api/internal/domain/platform/appconnection/service"
	appconnectiontest "github.com/infisical/api/internal/domain/platform/appconnection/testing"
	telemetrymodels "github.com/infisical/api/internal/domain/platform/telemetry/models"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/queue/queuetest"
)

const basePath = "/api/v1/app-connections"

type accessRules struct{ denied service.Action }

func (a *accessRules) Org(context.Context, *auth.Identity, uuid.UUID) (service.Checker, error) {
	return a, nil
}

func (a *accessRules) Project(context.Context, *auth.Identity, string) (service.Checker, error) {
	return a, nil
}

func (a *accessRules) Can(action service.Action, _ string) bool { return action != a.denied }

func (a *accessRules) Assert(action service.Action, id string) error {
	if !a.Can(action, id) {
		return errutil.Forbidden("Not allowed to %s app connections", action)
	}
	return nil
}

func (*accessRules) AssertAttachGateways() error { return nil }

type plaintextCipher struct{}

func (plaintextCipher) Encrypt(_ context.Context, _ models.Scope, data []byte) ([]byte, error) {
	return data, nil
}

func (plaintextCipher) Decrypt(_ context.Context, _ models.Scope, data []byte) ([]byte, error) {
	return data, nil
}

type unlimitedPlan struct{}

func (unlimitedPlan) Features(context.Context, uuid.UUID) (service.PlanFeatures, error) {
	return service.PlanFeatures{Gateway: true}, nil
}

func (unlimitedPlan) AssertAppConnectionsWithin(context.Context, uuid.UUID, func(context.Context) (int, error), func(int) string) error {
	return nil
}

type availableGateways struct{}

func (availableGateways) AssertAttachable(context.Context, uuid.UUID, uuid.UUID) error {
	return nil
}

func (availableGateways) AssertPoolAttachable(context.Context, *auth.Identity, uuid.UUID, uuid.UUID) error {
	return nil
}

func (availableGateways) RunWithPoolFailover(ctx context.Context, id uuid.UUID, _ models.Method, work func(context.Context, uuid.UUID) error) (uuid.UUID, error) { //nolint:gocritic // The Gateways interface takes Method by value.
	return id, work(ctx, id)
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(req *http.Request) (*http.Response, error) { return f(req) }

type recordedChange struct {
	actor      *auth.Identity
	event      telemetrymodels.Event
	properties map[string]any
}

type routeFixture struct {
	router    http.Handler
	store     *appconnectiontest.FakeStore
	actor     *auth.Identity
	rules     *accessRules
	bucket    route.RateLimit
	logs      []*audit.CreateAuditLogDTO
	auditErr  error
	telemetry []recordedChange
	rotations *appconnectiontest.FakeRotationStore
	jobs      *queuetest.Fake
}

func (f *routeFixture) CreateAuditLog(_ context.Context, dto *audit.CreateAuditLogDTO) error {
	if f.auditErr != nil {
		return f.auditErr
	}
	f.logs = append(f.logs, dto)
	return nil
}

func (f *routeFixture) Record(_ context.Context, actor *auth.Identity, event telemetrymodels.Event, properties map[string]any) {
	f.telemetry = append(f.telemetry, recordedChange{actor, event, properties})
}

func newRouteFixture(t *testing.T, upstream roundTripFunc, configure ...func(*registry.Deps)) *routeFixture {
	t.Helper()
	f := &routeFixture{
		store: appconnectiontest.NewFakeStore(), rules: &accessRules{},
		actor: &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: uuid.New()},
	}
	f.rotations, f.jobs = appconnectiontest.NewFakeRotationStore(f.store), queuetest.New()
	logger := slog.New(slog.DiscardHandler)
	writer := httpx.NewErrorWriter(logger)
	providers := &registry.Deps{
		Env:                              func(context.Context) (registry.Env, error) { return registry.Env{}, nil },
		LocalUniversalAuthClientIDExists: func(context.Context, string) (bool, error) { return false, nil },
		HTTPClient: &http.Client{Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
			if upstream == nil {
				t.Errorf("unexpected upstream request: %s", req.URL.Path)
				return nil, fmt.Errorf("unexpected upstream request")
			}
			return upstream(req)
		})},
	}
	for _, setup := range configure {
		setup(providers)
	}
	stores := service.Stores{Connections: f.store, Usage: appconnectiontest.NewFakeUsageStore()}
	svc := service.New(t.Context(), logger, &service.Deps{
		Store: f.store, Tx: pgtx.NewInMemoryRunner(stores, f.store.Snapshot),
		Permission: f.rules, Cipher: plaintextCipher{}, Plan: unlimitedPlan{}, Gateways: availableGateways{}, Providers: providers, Telemetry: f,
		Rotations: f.rotations,
		Rotation: service.RotationDeps{
			Queue: f.jobs,
			Providers: map[models.RotationStrategy]registry.RotationProviderFactory{
				models.RotationStrategyAzureClientSecret: rotationazure.New(providers.HTTPClient),
			},
		},
	})
	h := New(svc, f, &registry.RouteDeps{Deps: providers, Logger: logger, Connect: svc.Connect, SaveRefreshedCredentials: svc.SaveRefreshedCredentials})
	mux := chi.NewRouter()
	r := route.NewRouter(mux, &route.Hooks{
		Auth: func(spec route.AuthSpec) func(http.Handler) http.Handler {
			return func(next http.Handler) http.Handler {
				return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
					if !slices.Contains(spec.Modes, auth.AuthMode(req.Header.Get("Test-Auth-Mode"))) {
						writer.Write(w, req, errutil.Unauthorized("Authentication required"))
						return
					}
					next.ServeHTTP(w, req.WithContext(auth.WithIdentity(req.Context(), f.actor)))
				})
			}
		},
		RateLimit: func(limit route.RateLimit) func(http.Handler) http.Handler {
			return func(next http.Handler) http.Handler {
				return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
					f.bucket = limit
					next.ServeHTTP(w, req)
				})
			}
		},
		WriteError: writer.Write,
	}, nil)
	r.Route(basePath, h.Register)
	f.router = mux
	return f
}

func (f *routeFixture) request(t *testing.T, method, path, body string, mode auth.AuthMode, status int) string {
	t.Helper()
	f.bucket = route.NoLimit
	req := httptest.NewRequestWithContext(t.Context(), method, basePath+path, strings.NewReader(body))
	req.Header.Set("Test-Auth-Mode", string(mode))
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	res := httptest.NewRecorder()
	f.router.ServeHTTP(res, req)
	require.Equal(t, status, res.Code, res.Body.String())
	return res.Body.String()
}

func (f *routeFixture) seed(t *testing.T, provider models.Provider, credentials string) string {
	t.Helper()
	connection, err := models.New(models.NewInput{
		Name: "seed-" + string(provider), Provider: provider, Method: "api-key", Scope: models.Scope{OrgID: f.actor.OrgID},
		EncryptedCredentials: []byte(credentials),
	})
	require.NoError(t, err)
	saved, err := f.store.Insert(t.Context(), connection)
	require.NoError(t, err)
	return saved.ID().String()
}

func upstreamResponse(status int, body string) (*http.Response, error) {
	res := httptest.NewRecorder()
	res.WriteHeader(status)
	res.Body.WriteString(body)
	return res.Result(), nil
}

func TestRegister_RotateCredentials(t *testing.T) {
	f := newRouteFixture(t, nil)
	id := f.seed(t, models.ProviderAnthropic, `{"apiKey":"hidden-secret"}`)
	path := "/anthropic/" + id + "/rotate-credentials"
	f.request(t, http.MethodPost, path, "", auth.AuthMode("invalid"), http.StatusUnauthorized)
	f.request(t, http.MethodPost, path, "", auth.AuthModeJWT, http.StatusNotFound)
	require.Empty(t, f.logs)
	require.Empty(t, f.jobs.Jobs())

	// Seed a configured row to test the shared route independently of provider validation.
	schedule, err := models.NewRotationSchedule(30, models.RotateAtUTC{})
	require.NoError(t, err)
	rotation, err := models.NewCredentialRotation(&models.CredentialRotationRecord{
		ConnectionID: uuid.MustParse(id), Strategy: models.RotationStrategyAzureClientSecret,
		Schedule: schedule, EncryptedConfig: []byte("{}"), EncryptedGenerated: []byte("[{},null]"),
	}, time.Now(), models.RotationTiming{})
	require.NoError(t, err)
	_, err = f.rotations.Insert(t.Context(), rotation)
	require.NoError(t, err)

	f.rules.denied = service.ActionRotateCredentials
	f.request(t, http.MethodPost, path, "", auth.AuthModeIdentityAccessToken, http.StatusForbidden)
	require.Empty(t, f.jobs.Jobs())
	f.rules.denied = ""
	body := f.request(t, http.MethodPost, path, "", auth.AuthModeOAuth, http.StatusOK)
	require.Equal(t, route.WriteLimit, f.bucket)
	require.Contains(t, body, `"appConnection":{`)
	require.Contains(t, body, `"credentials":{}`)
	require.NotContains(t, body, "hidden-secret")
	require.Len(t, f.jobs.Jobs(), 1)
	require.Len(t, f.logs, 1)
	require.Equal(t, audit.EventTypeRotateAppConnectionCredentials, f.logs[0].Event.Type)
	require.Equal(t, audit.RotateAppConnectionCredentialsEventMetadata{ConnectionID: id}, f.logs[0].Event.Metadata)
}

func TestRotationScheduleValidation_PreservesOmissionAndZero(t *testing.T) {
	var validation issues
	partial := validation.rotation([]byte(`{"rotateAtUtc":{"hours":0,"minutes":0}}`), true, true, "Azure")
	require.NoError(t, validation.err())
	require.Nil(t, partial.Interval)
	require.Equal(t, &models.RotateAtUTC{}, partial.At)
	empty := validation.rotation([]byte(`{}`), true, true, "Azure")
	require.NoError(t, validation.err())
	require.Equal(t, &models.RotationScheduleChange{}, empty)

	validation.rotation([]byte(`{"rotationInterval":366,"rotateAtUtc":{"hours":0.5,"minutes":null}}`), true, false, "Azure")
	require.Equal(t, issues{
		{Code: "too_big", Message: "Number must be less than or equal to 365", Path: []any{"rotation", "rotationInterval"}},
		{Code: "invalid_type", Message: "Expected integer, received float", Path: []any{"rotation", "rotateAtUtc", "hours"}},
		{Code: "invalid_type", Message: "Expected number, received null", Path: []any{"rotation", "rotateAtUtc", "minutes"}},
	}, validation)
}

func TestRegister_GenericConnections(t *testing.T) {
	f := newRouteFixture(t, nil)
	body := f.request(t, http.MethodGet, "/", "", auth.AuthModeJWT, http.StatusOK)
	require.JSONEq(t, `{"appConnections":[]}`, body)
	require.Equal(t, route.ReadLimit, f.bucket)
	require.Len(t, f.logs, 1)
	require.Equal(t, audit.EventTypeGetAppConnections, f.logs[0].Event.Type)
	require.Equal(t, audit.GetAppConnectionsEventMetadata{ConnectionIDs: []string{}}, f.logs[0].Event.Metadata)

	body = f.request(t, http.MethodGet, "/options", "", auth.AuthModeIdentityAccessToken, http.StatusOK)
	require.Contains(t, body, `"appConnectionOptions":`)
	require.Contains(t, body, `"app":"anthropic"`)
	require.Contains(t, body, `"app":"fireworks"`)
	require.Len(t, f.logs, 1)
	require.Empty(t, f.telemetry)

	f.rules.denied = service.ActionRead
	body = f.request(t, http.MethodGet, "/", "", auth.AuthModeJWT, http.StatusForbidden)
	require.Contains(t, body, `"message":"Not allowed to read app connections"`)
	require.Len(t, f.logs, 1)
	require.Zero(t, f.store.Len())
}

func TestRegister_DeferredProvider(t *testing.T) {
	registry.RegisterDeferred(models.ProviderBuildkite, registry.Method{Method: "api-token"})
	f := newRouteFixture(t, nil)
	id := f.seed(t, models.ProviderBuildkite, `{"apiToken":"fixture"}`)
	root := "/buildkite"
	for _, req := range []struct{ method, path, body string }{
		{http.MethodPost, root, `{}`},
		{http.MethodPatch, root + "/" + id, `{"name":"changed"}`},
		{http.MethodPost, root + "/" + id + "/rotate-credentials", ""},
	} {
		body := f.request(t, req.method, req.path, req.body, auth.AuthModeJWT, http.StatusBadRequest)
		require.Contains(t, body, `"error":"BadRequest"`)
		require.Contains(t, body, "Buildkite is not supported in this version")
		require.Equal(t, route.WriteLimit, f.bucket)
	}
	require.Empty(t, f.logs)
	require.Empty(t, f.telemetry)
	for _, path := range []string{root, root + "/" + id, root + "/connection-name/seed-buildkite"} {
		body := f.request(t, http.MethodGet, path, "", auth.AuthModeJWT, http.StatusOK)
		require.Contains(t, body, "seed-buildkite")
		require.NotContains(t, body, "fixture")
	}
	f.request(t, http.MethodDelete, root+"/"+id, "", auth.AuthModeJWT, http.StatusOK)
	require.JSONEq(t, `{"appConnections":[]}`, f.request(t, http.MethodGet, root, "", auth.AuthModeJWT, http.StatusOK))
}

func TestRegister_ProviderCRUDTelemetry(t *testing.T) {
	f := newRouteFixture(t, func(req *http.Request) (*http.Response, error) {
		require.Equal(t, "api.fireworks.ai", req.URL.Host)
		require.Equal(t, "/v1/accounts/example", req.URL.Path)
		require.Equal(t, "Bearer test-value", req.Header.Get("Authorization"))
		return upstreamResponse(http.StatusOK, `{}`)
	})
	body := f.request(t, http.MethodPost, "/fireworks", `{"name":"new-connection","method":"api-key","credentials":{"accountId":"example","apiKey":"test-value"}}`, auth.AuthModeJWT, http.StatusOK)
	require.Equal(t, route.WriteLimit, f.bucket)
	require.Contains(t, body, `"credentials":{"accountId":"example"}`)
	require.NotContains(t, body, "test-value")
	require.Len(t, f.telemetry, 1)
	require.Equal(t, audit.EventTypeCreateAppConnection, f.logs[0].Event.Type)
	id, ok := f.telemetry[0].properties["appConnectionId"].(string)
	require.True(t, ok)
	require.Contains(t, body, id)
	path := "/fireworks/" + id

	f.rules.denied = service.ActionEdit
	f.request(t, http.MethodPatch, path, `{"name":"rejected"}`, auth.AuthModeJWT, http.StatusForbidden)
	require.Len(t, f.telemetry, 1)
	require.Len(t, f.logs, 1)
	require.Equal(t, 1, f.store.Len())
	f.rules.denied = ""
	body = f.request(t, http.MethodGet, path, "", auth.AuthModeJWT, http.StatusOK)
	require.Contains(t, body, `"name":"new-connection"`)

	f.auditErr = fmt.Errorf("audit unavailable")
	f.request(t, http.MethodPatch, path, `{"name":"saved-before-auditing"}`, auth.AuthModeJWT, http.StatusInternalServerError)
	require.Len(t, f.telemetry, 1)
	f.auditErr = nil
	body = f.request(t, http.MethodPatch, path, `{"name":"updated"}`, auth.AuthModeJWT, http.StatusOK)
	require.Contains(t, body, `"name":"updated"`)
	f.request(t, http.MethodDelete, path, "", auth.AuthModeJWT, http.StatusOK)
	require.Zero(t, f.store.Len())

	require.Equal(t, []recordedChange{
		{f.actor, telemetrymodels.EventAppConnectionCreated, map[string]any{"appConnectionId": id, "app": "fireworks", "method": "api-key"}},
		{f.actor, telemetrymodels.EventAppConnectionUpdated, map[string]any{"appConnectionId": id, "app": "fireworks"}},
		{f.actor, telemetrymodels.EventAppConnectionDeleted, map[string]any{"appConnectionId": id, "app": "fireworks"}},
	}, f.telemetry)
	require.Len(t, f.logs, 4)
	require.Equal(t, audit.EventTypeUpdateAppConnection, f.logs[2].Event.Type)
	require.Equal(t, audit.EventTypeDeleteAppConnection, f.logs[3].Event.Type)
}

func TestRegister_AnthropicModels(t *testing.T) {
	calls := 0
	status := http.StatusOK
	empty := false
	f := newRouteFixture(t, func(req *http.Request) (*http.Response, error) {
		calls++
		require.Equal(t, "api.anthropic.com", req.URL.Host)
		require.Equal(t, "/v1/models", req.URL.Path)
		require.Equal(t, "1000", req.URL.Query().Get("limit"))
		require.Equal(t, "test-value", req.Header.Get("x-api-key"))
		require.Equal(t, "2023-06-01", req.Header.Get("anthropic-version"))
		if calls == 1 {
			return upstreamResponse(http.StatusTooManyRequests, `{}`)
		}
		if status != http.StatusOK || empty {
			return upstreamResponse(status, `{}`)
		}
		if req.URL.Query().Get("after_id") == "" {
			return upstreamResponse(status, `{"data":[{"id":"claude","display_name":"Claude 3.5 Sonnet","created_at":"2026-01-01"}],"has_more":true,"last_id":"claude"}`)
		}
		require.Equal(t, "claude", req.URL.Query().Get("after_id"))
		return upstreamResponse(status, `{"data":[{"id":"model-2"}]}`)
	})
	path := "/anthropic/" + f.seed(t, models.ProviderAnthropic, `{"apiKey":"test-value"}`) + "/models"
	f.request(t, http.MethodGet, path, "", auth.AuthModeOAuth, http.StatusUnauthorized)
	f.request(t, http.MethodGet, "/anthropic/invalid/models", "", auth.AuthModeJWT, http.StatusUnprocessableEntity)
	require.Zero(t, calls)
	body := f.request(t, http.MethodGet, path, "", auth.AuthModeJWT, http.StatusOK)
	require.Equal(t, route.ReadLimit, f.bucket)
	require.JSONEq(t, `{"models":[{"id":"claude","displayName":"Claude 3.5 Sonnet","family":"Claude Sonnet","createdAt":"2026-01-01"},{"id":"model-2","displayName":"model-2","family":null,"createdAt":null}]}`, body)
	require.Equal(t, 3, calls)

	empty = true
	require.JSONEq(t, `{"models":[]}`, f.request(t, http.MethodGet, path, "", auth.AuthModeJWT, http.StatusOK))
	status = http.StatusUnauthorized
	body = f.request(t, http.MethodGet, path, "", auth.AuthModeJWT, http.StatusBadRequest)
	require.Contains(t, body, `"message":"Couldn't list models: Anthropic rejected the connection's API key"`)
	require.Contains(t, body, `"error":"BadRequest"`)
	require.Empty(t, f.logs)
	require.Empty(t, f.telemetry)
}

func TestRegister_FireworksServiceAccounts(t *testing.T) {
	calls := 0
	status := http.StatusOK
	f := newRouteFixture(t, func(req *http.Request) (*http.Response, error) {
		calls++
		require.Equal(t, "api.fireworks.ai", req.URL.Host)
		require.Equal(t, "/v1/accounts/example/users", req.URL.Path)
		require.Equal(t, "200", req.URL.Query().Get("pageSize"))
		require.Equal(t, "service_account=true", req.URL.Query().Get("filter"))
		require.Equal(t, "Bearer test-value", req.Header.Get("Authorization"))
		return upstreamResponse(status, `{"users":[{"name":"svc","displayName":"Service","role":"USER","serviceAccount":true,"state":"ACTIVE","extra":"removed"},{"name":"a-person","serviceAccount":false}]}`)
	})
	path := "/fireworks/" + f.seed(t, models.ProviderFireworks, `{"accountId":"example","apiKey":"test-value"}`) + "/service-accounts"
	otherPath := "/fireworks/" + f.seed(t, models.ProviderAnthropic, `{"apiKey":"test-value"}`) + "/service-accounts"

	f.request(t, http.MethodGet, path, "", auth.AuthModeIdentityAccessToken, http.StatusUnauthorized)
	f.rules.denied = service.ActionConnect
	f.request(t, http.MethodGet, otherPath, "", auth.AuthModeOAuth, http.StatusForbidden)
	f.rules.denied = ""
	f.request(t, http.MethodGet, otherPath, "", auth.AuthModeOAuth, http.StatusBadRequest)
	f.request(t, http.MethodGet, "/fireworks/"+uuid.NewString()+"/service-accounts", "", auth.AuthModeOAuth, http.StatusNotFound)
	require.Zero(t, calls)
	body := f.request(t, http.MethodGet, path, "", auth.AuthModeOAuth, http.StatusOK)
	require.Equal(t, route.ReadLimit, f.bucket)
	require.JSONEq(t, `{"serviceAccounts":[{"name":"svc","displayName":"Service","role":"USER","serviceAccount":true,"state":"ACTIVE"}]}`, body)
	status = http.StatusForbidden
	body = f.request(t, http.MethodGet, path, "", auth.AuthModeJWT, http.StatusOK)
	require.JSONEq(t, `{"serviceAccounts":[]}`, body)
	require.Equal(t, 2, calls)
	require.Equal(t, 2, f.store.Len())
	require.Empty(t, f.logs)
	require.Empty(t, f.telemetry)
}
