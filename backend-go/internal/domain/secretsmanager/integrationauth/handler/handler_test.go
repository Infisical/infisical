package handler_test

import (
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/go-chi/chi/v5"

	"github.com/infisical/api/internal/domain/secretsmanager/integrationauth/handler"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
)

func TestPendingRoutesRegister(t *testing.T) {
	mux := chi.NewRouter()
	r := route.NewRouter(mux, &route.Hooks{
		WriteError: httpx.NewErrorWriter(slog.New(slog.DiscardHandler)).Write,
		Auth: func(route.AuthSpec) func(http.Handler) http.Handler {
			return func(h http.Handler) http.Handler { return h }
		},
	}, nil)
	r.Route("/prefix", handler.Register)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequestWithContext(t.Context(), http.MethodPost, "/prefix/", http.NoBody))
	if rec.Code != http.StatusNotImplemented && rec.Code != http.StatusMethodNotAllowed && rec.Code != http.StatusNotFound {
		t.Fatalf("status %d, want a refusal", rec.Code)
	}
}
