package handler_test

import (
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/go-chi/chi/v5"

	"github.com/infisical/api/internal/domain/platform/mcp/handler"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
)

func TestPendingRoutesRegister(t *testing.T) {
	mux := chi.NewRouter()
	r := route.NewRouter(mux, &route.Hooks{WriteError: httpx.NewErrorWriter(slog.New(slog.DiscardHandler)).Write}, nil)
	r.Route("/prefix", handler.Register)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequestWithContext(t.Context(), http.MethodPost, "/prefix/", http.NoBody))
	if rec.Code < 400 {
		t.Fatalf("status %d, want a refusal", rec.Code)
	}
}

func TestMCPEndpointIsNotImplemented(t *testing.T) {
	mux := chi.NewRouter()
	r := route.NewRouter(mux, &route.Hooks{WriteError: httpx.NewErrorWriter(slog.New(slog.DiscardHandler)).Write}, nil)
	r.Route("/api/mcp", handler.Register)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequestWithContext(t.Context(), http.MethodPost, "/api/mcp", http.NoBody))
	if rec.Code != http.StatusNotImplemented {
		t.Fatalf("status %d, want 501", rec.Code)
	}
}
