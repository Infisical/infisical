package handler_test

import (
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"

	"github.com/infisical/api/internal/domain/agentvault/proxy/handler"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// Requests refused by validation never reach the service, so a handler without one is enough here.
func newMux(t *testing.T) http.Handler {
	t.Helper()
	mux := chi.NewRouter()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	ew := httpx.NewErrorWriter(logger)
	passThrough := func(route.AuthSpec) func(http.Handler) http.Handler {
		return func(next http.Handler) http.Handler { return next }
	}
	spec := route.NewSpec()
	r := route.NewRouter(mux, &route.Hooks{WriteError: ew.Write, Auth: passThrough}, spec)
	r.Route("/api/v1/agent-vault/proxies", handler.New(logger, nil, nil).Register)
	_ = spec.Document()
	return mux
}

func TestValidationRejections(t *testing.T) {
	mux := newMux(t)
	const id = "4f1c6a52-2b7e-4d8a-9d7a-3c0a8f0e2b11"
	for _, tc := range []struct {
		name, method, path, body, want string
	}{
		{"patch needs a setting", http.MethodPatch, "/" + id, `{}`, "Provide at least one setting to update"},
		{"name must be a slug", http.MethodPost, "/", `{"name":"Bad Name"}`, "Name field can only contain lowercase letters, numbers, and hyphens"},
		{"name too long", http.MethodPost, "/", `{"name":"` + strings.Repeat("a", 65) + `"}`, "Name field must be at most 64 lowercase characters"},
		{"description control chars", http.MethodPost, "/", `{"name":"edge","description":"a\nb"}`, "line breaks"},
		{"poll interval range", http.MethodPost, "/", `{"name":"edge","pollInterval":5}`, "pollInterval"},
		{"unknown traffic policy", http.MethodPatch, "/" + id, `{"trafficPolicy":"nope"}`, "trafficPolicy"},
		{"bad host exception", http.MethodPatch, "/" + id, `{"allowedHosts":"https://a.example.com"}`, "allowedHosts"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			rec := httptest.NewRecorder()
			req := httptest.NewRequest(tc.method, "/api/v1/agent-vault/proxies"+tc.path, strings.NewReader(tc.body))
			req.Header.Set("Content-Type", "application/json")
			mux.ServeHTTP(rec, req)
			if rec.Code != http.StatusUnprocessableEntity || !strings.Contains(rec.Body.String(), tc.want) {
				t.Fatalf("status %d body %s, want 422 containing %q", rec.Code, rec.Body.String(), tc.want)
			}
		})
	}
}
