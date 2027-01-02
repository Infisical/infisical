package handler_test

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/integrationauth/handler"
	"github.com/infisical/api/internal/domain/secretsmanager/integrationauth/service"
	integrationauthtest "github.com/infisical/api/internal/domain/secretsmanager/integrationauth/testing"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type noAudit struct{}

func (noAudit) Record(context.Context, *auth.Identity, *audit.RecordInput) {}

func newMux(t *testing.T) *chi.Mux {
	t.Helper()
	svc := service.New(context.Background(), slog.New(slog.DiscardHandler), &service.Deps{Store: integrationauthtest.NewFakeStore()})
	mux := chi.NewRouter()
	identity := &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: uuid.New()}
	r := route.NewRouter(mux, &route.Hooks{
		WriteError: httpx.NewErrorWriter(slog.New(slog.DiscardHandler)).Write,
		Auth: func(route.AuthSpec) func(http.Handler) http.Handler {
			return func(h http.Handler) http.Handler {
				return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
					h.ServeHTTP(w, req.WithContext(auth.WithIdentity(req.Context(), identity)))
				})
			}
		},
	}, nil)
	r.Route("/api/v1/integration-auth", handler.New(svc, noAudit{}).Register)
	return mux
}

func serve(t *testing.T, mux *chi.Mux, method, path, body string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequestWithContext(t.Context(), method, path, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	return rec
}

func TestOptions_WireShape(t *testing.T) {
	rec := serve(t, newMux(t), http.MethodGet, "/api/v1/integration-auth/integration-options", "")
	if rec.Code != http.StatusOK {
		t.Fatalf("status %d: %s", rec.Code, rec.Body)
	}
	var res struct {
		IntegrationOptions []map[string]any `json:"integrationOptions"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &res); err != nil {
		t.Fatal(err)
	}
	heroku := res.IntegrationOptions[0]
	if _, has := heroku["clientId"]; has || heroku["docsLink"] != "" || heroku["isAvailable"] != true {
		t.Fatalf("heroku = %v", heroku)
	}
	if res.IntegrationOptions[4]["clientId"] != "" {
		t.Fatalf("render = %v", res.IntegrationOptions[4])
	}
}

func TestRoutes_Refusals(t *testing.T) {
	mux := newMux(t)
	cases := []struct {
		method, path, body string
		status             int
	}{
		{http.MethodPost, "/api/v1/integration-auth/access-token", `{"integration":"github"}`, http.StatusUnprocessableEntity},
		{http.MethodPatch, "/api/v1/integration-auth/x", `{"integration":"not-an-integration"}`, http.StatusUnprocessableEntity},
		{http.MethodPatch, "/api/v1/integration-auth/x", `{"url":"not a url"}`, http.StatusUnprocessableEntity},
		{http.MethodDelete, "/api/v1/integration-auth/?integration=github", "", http.StatusUnprocessableEntity},
		{http.MethodGet, "/api/v1/integration-auth/x", "", http.StatusNotFound},
		{http.MethodGet, "/api/v1/integration-auth/x/apps", "", http.StatusNotImplemented},
		{http.MethodPost, "/api/v1/integration-auth/oauth-token", `{}`, http.StatusNotImplemented},
	}
	for _, tc := range cases {
		if rec := serve(t, mux, tc.method, tc.path, tc.body); rec.Code != tc.status {
			t.Errorf("%s %s = %d, want %d: %s", tc.method, tc.path, rec.Code, tc.status, rec.Body)
		}
	}
}
