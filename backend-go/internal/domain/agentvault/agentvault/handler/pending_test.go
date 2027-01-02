package handler_test

import (
	"context"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/go-chi/chi/v5"

	avhandler "github.com/infisical/api/internal/domain/agentvault/agentvault/handler"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
)

func TestPendingRoutesAnswerNotImplemented(t *testing.T) {
	mux := chi.NewRouter()
	errors := httpx.NewErrorWriter(slog.New(slog.DiscardHandler))
	router := route.NewRouter(mux, &route.Hooks{
		WriteError: errors.Write,
		Auth: func(route.AuthSpec) func(http.Handler) http.Handler {
			return func(next http.Handler) http.Handler { return next }
		},
	}, route.NewSpec())
	router.Route("/api/v1/agent-vault", avhandler.RegisterPending)
	router.Route("/api/v1/agent-vault/hooks", func(r *route.Router) {
		route.Register(r, route.Route[route.Empty, struct{}]{
			Method: http.MethodGet, Path: "/", OperationID: "listAgentVaultHooks",
			Handler: func(context.Context, *route.Empty) (*struct{}, error) { return &struct{}{}, nil },
		})
	})

	for path, want := range map[string]int{
		"/api/v1/agent-vault/members":                                               http.StatusNotImplemented,
		"/api/v1/agent-vault/skills/builtin":                                        http.StatusNotImplemented,
		"/api/v1/agent-vault/services/6f9619ff-8b86-4d01-b42d-00cf4fc964ff/members": http.StatusNotImplemented,
		"/api/v1/agent-vault/hooks":                                                 http.StatusOK,
	} {
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
		if rec.Code != want {
			t.Errorf("%s = %d, want %d", path, rec.Code, want)
		}
	}
}
