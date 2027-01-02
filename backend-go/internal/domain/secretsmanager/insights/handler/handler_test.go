package handler_test

import (
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"

	"github.com/infisical/api/internal/domain/secretsmanager/insights/handler"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
)

func newMux(t *testing.T) *chi.Mux {
	t.Helper()
	mux := chi.NewRouter()
	r := route.NewRouter(mux, &route.Hooks{
		WriteError: httpx.NewErrorWriter(slog.New(slog.DiscardHandler)).Write,
		Auth: func(route.AuthSpec) func(http.Handler) http.Handler {
			return func(h http.Handler) http.Handler { return h }
		},
	}, nil)
	r.Route("/api/v1/insights", handler.New(nil, nil).Register)
	return mux
}

func serve(t *testing.T, mux *chi.Mux, method, path, body string) *httptest.ResponseRecorder {
	t.Helper()
	rec := httptest.NewRecorder()
	req := httptest.NewRequestWithContext(t.Context(), method, path, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	mux.ServeHTTP(rec, req)
	return rec
}

func TestReadActivityRoutesAreNotImplemented(t *testing.T) {
	mux := newMux(t)
	for _, path := range []string{
		"/api/v1/insights/p1/secrets/unused-access",
		"/api/v1/insights/p1/secrets/unused-access/user/u1",
		"/api/v1/insights/p1/secrets/read-activity/API_KEY",
	} {
		if rec := serve(t, mux, http.MethodGet, path, ""); rec.Code != http.StatusNotImplemented {
			t.Fatalf("%s = %d, want 501", path, rec.Code)
		}
	}
}

func TestQueryAndBodyValidation(t *testing.T) {
	mux := newMux(t)
	for _, tc := range []struct{ method, path, body string }{
		{http.MethodGet, "/api/v1/insights/p1/secrets/calendar?month=13&year=2026", ""},
		{http.MethodGet, "/api/v1/insights/p1/secrets/calendar?month=3&year=1999", ""},
		{http.MethodGet, "/api/v1/insights/p1/usage/auth-methods?days=91", ""},
		{http.MethodGet, "/api/v1/insights/p1/secrets/summary?staleSecretsLimit=101", ""},
		{http.MethodGet, "/api/v1/insights/secrets/projects?offset=10001", ""},
		{http.MethodPost, "/api/v1/insights/secrets/search-by-value", `{"secretValue":""}`},
	} {
		if rec := serve(t, mux, tc.method, tc.path, tc.body); rec.Code != http.StatusUnprocessableEntity {
			t.Fatalf("%s %s = %d, want 422: %s", tc.method, tc.path, rec.Code, rec.Body)
		}
	}
}
