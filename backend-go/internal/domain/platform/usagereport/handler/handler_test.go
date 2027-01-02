package handler_test

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/infisical/api/internal/domain/platform/usagereport/handler"
	"github.com/infisical/api/internal/domain/platform/usagereport/service"
	usagereporttest "github.com/infisical/api/internal/domain/platform/usagereport/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type license struct{ offline bool }

func (l license) HasOfflineLicenseKey() bool { return l.offline }
func (license) LicenseID() string            { return "license-1" }

// newServer mounts the route behind an auth hook that admits the caller only when the route
// declares the caller's auth mode, as the real one does.
func newServer(t *testing.T, offline bool, caller *auth.Identity) http.Handler {
	t.Helper()
	store := usagereporttest.NewFakeStore()
	store.AddUser(usagereporttest.FakeUser{AuthMethods: []string{"email"}})
	svc := service.New(t.Context(), slog.New(slog.DiscardHandler), &service.Deps{
		Store: store, License: license{offline},
		Now: func() time.Time { return time.Date(2026, 3, 1, 12, 0, 0, 0, time.UTC) },
	})

	mux := chi.NewRouter()
	errors := httpx.NewErrorWriter(slog.New(slog.DiscardHandler))
	router := route.NewRouter(mux, &route.Hooks{
		WriteError: errors.Write,
		Auth: func(spec route.AuthSpec) func(http.Handler) http.Handler {
			return func(next http.Handler) http.Handler {
				return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					if caller == nil || !slices.Contains(spec.Modes, caller.AuthMode) {
						errors.Write(w, r, errutil.Unauthorized("Token missing"))
						return
					}
					next.ServeHTTP(w, r.WithContext(auth.WithIdentity(r.Context(), caller)))
				})
			}
		},
	}, nil)
	router.Route("/api/v1/admin", handler.New(svc).Register)
	return mux
}

type errorBody struct {
	StatusCode int    `json:"statusCode"`
	Error      string `json:"error"`
	Message    string `json:"message"`
}

func generate(t *testing.T, server http.Handler) (int, []byte) {
	t.Helper()
	recorder := httptest.NewRecorder()
	server.ServeHTTP(recorder, httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/api/v1/admin/usage-report/generate", nil))
	body, _ := io.ReadAll(recorder.Body)
	return recorder.Code, body
}

func TestGenerateUsageReport_SuperAdminGetsTheSignedReport(t *testing.T) {
	for _, mode := range []auth.AuthMode{auth.AuthModeJWT, auth.AuthModeIdentityAccessToken} {
		status, body := generate(t, newServer(t, true, &auth.Identity{AuthMode: mode, IsSuperAdmin: true}))

		var report map[string]string
		if err := json.Unmarshal(body, &report); err != nil || status != http.StatusOK {
			t.Fatalf("%s: status %d, body %s", mode, status, body)
		}
		if report["csvContent"] == "" || report["signature"] == "" || report["filename"] == "" || len(report) != 3 {
			t.Errorf("%s: report = %v, want csvContent, signature and filename only", mode, report)
		}
	}
}

func TestGenerateUsageReport_Rejections(t *testing.T) {
	cases := []struct {
		name    string
		offline bool
		caller  *auth.Identity
		want    errorBody
	}{
		{"no credentials", true, nil, errorBody{401, "UnauthorizedError", "Token missing"}},
		{"auth mode the route does not accept", true, &auth.Identity{AuthMode: auth.AuthModeServiceToken, IsSuperAdmin: true},
			errorBody{401, "UnauthorizedError", "Token missing"}},
		{"not a super admin", true, &auth.Identity{AuthMode: auth.AuthModeJWT},
			errorBody{403, "ForbiddenError", "Requires elevated super admin privileges"}},
		{"no offline license", false, &auth.Identity{AuthMode: auth.AuthModeJWT, IsSuperAdmin: true},
			errorBody{400, "BadRequest", "Offline usage reports are not enabled. Usage reports are only available for self-hosted offline instances"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			status, body := generate(t, newServer(t, tc.offline, tc.caller))

			var got errorBody
			if err := json.Unmarshal(body, &got); err != nil {
				t.Fatalf("body %s: %v", body, err)
			}
			if status != tc.want.StatusCode || got != tc.want {
				t.Errorf("status %d, body %+v; want %+v", status, got, tc.want)
			}
		})
	}
}
