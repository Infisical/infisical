package instancestatus

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type fixedSettings struct {
	settings Settings
	err      error
}

func (f fixedSettings) InstanceStatusSettings(context.Context) (Settings, error) {
	return f.settings, f.err
}

func serve(t *testing.T, features Features, settings SettingsReader) *httptest.ResponseRecorder {
	t.Helper()
	h := NewHandler(features, settings)
	h.now = func() time.Time { return time.Date(2026, 3, 4, 5, 6, 7, 500_000_000, time.FixedZone("EST", -5*3600)) }
	mux := chi.NewRouter()
	errorWriter := httpx.NewErrorWriter(slog.New(slog.NewTextHandler(io.Discard, nil)))
	h.Register(route.NewRouter(mux, &route.Hooks{WriteError: errorWriter.Write}, route.NewSpec()))

	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/api/status", http.NoBody))
	return rec
}

func TestStatus_ReportsConfiguredFeatures(t *testing.T) {
	rec := serve(t,
		Features{EmailConfigured: true, RedisConfigured: true, SAMLDefaultOrgSlug: "acme", MaxIdentityAccessTokenTTL: 7776000},
		fixedSettings{settings: Settings{AllowSignUp: true}})

	require.Equal(t, http.StatusOK, rec.Code)
	require.JSONEq(t, `{
		"date": "2026-03-04T10:06:07.500Z",
		"message": "Ok",
		"emailConfigured": true,
		"inviteOnlySignup": true,
		"redisConfigured": true,
		"secretScanningConfigured": false,
		"samlDefaultOrgSlug": "acme",
		"auditLogStorageDisabled": false,
		"maxIdentityAccessTokenTTL": 7776000
	}`, rec.Body.String())
}

func TestStatus_OmitsUnsetSAMLDefaultOrg(t *testing.T) {
	rec := serve(t, Features{}, fixedSettings{settings: Settings{AuditLogStorageDisabled: true}})

	require.Equal(t, http.StatusOK, rec.Code)
	require.NotContains(t, rec.Body.String(), "samlDefaultOrgSlug")
	require.Contains(t, rec.Body.String(), `"auditLogStorageDisabled":true`)
	require.Contains(t, rec.Body.String(), `"inviteOnlySignup":false`)
}

func TestStatus_SettingsFailureIsNotReportedHealthy(t *testing.T) {
	rec := serve(t, Features{}, fixedSettings{err: errors.New("database is down")})

	require.Equal(t, http.StatusInternalServerError, rec.Code)
	require.NotContains(t, rec.Body.String(), "database is down")
}
