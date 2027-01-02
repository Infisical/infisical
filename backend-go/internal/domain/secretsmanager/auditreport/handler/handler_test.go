package handler_test

import (
	"context"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/auditreport/handler"
	"github.com/infisical/api/internal/domain/secretsmanager/auditreport/service"
	auditreporttest "github.com/infisical/api/internal/domain/secretsmanager/auditreport/testing"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type noAudit struct{}

func (noAudit) Record(context.Context, *auth.Identity, *audit.RecordInput) {}

type noPlan struct{}

func (noPlan) HasInsights(context.Context, uuid.UUID) bool { return false }

func TestRoutes_ValidateBeforeService(t *testing.T) {
	st := auditreporttest.NewFakeStore()
	svc := service.New(context.Background(), slog.New(slog.DiscardHandler), &service.Deps{Store: st, Plans: noPlan{}})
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
	r.Route("/api/v1/insights", handler.New(svc, noAudit{}).Register)

	cases := []struct {
		method, path, body string
		status             int
		contains           string
	}{
		{http.MethodPost, "/api/v1/insights/p1/secrets/reports", `{"reports":[]}`, 422, ""},
		{http.MethodPost, "/api/v1/insights/p1/secrets/reports", `{"reports":[{"type":"ORG_USAGE_SUMMARY"}]}`, 422, "Invalid discriminator value"},
		{http.MethodPost, "/api/v1/insights/p1/secrets/reports", `{"reports":[{"type":"STALE_SECRETS","inputs":{"staleDays":0}}]}`, 422, "greater than or equal to 1"},
		{http.MethodPost, "/api/v1/insights/p1/secrets/reports", `{"reports":[{"type":"STALE_SECRETS","inputs":null}]}`, 422, "Expected object, received null"},
		{http.MethodPost, "/api/v1/insights/secrets/reports", `{"reports":[{"type":"ORG_USAGE_SUMMARY"}],"emailRecipients":["nope"]}`, 422, "Invalid email"},
		{http.MethodGet, "/api/v1/insights/secrets/reports?limit=101", "", 422, ""},
		{http.MethodDelete, "/api/v1/insights/secrets/reports/not-a-uuid", "", 422, ""},
		{http.MethodPost, "/api/v1/insights/p1/secrets/reports", `{"reports":[{"type":"STALE_SECRETS"}]}`, 400, "Audit reports are not available on your plan"},
	}
	for _, tc := range cases {
		req := httptest.NewRequestWithContext(t.Context(), tc.method, tc.path, strings.NewReader(tc.body))
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		if rec.Code != tc.status || !strings.Contains(rec.Body.String(), tc.contains) {
			t.Errorf("%s %s %s = %d %s, want %d containing %q", tc.method, tc.path, tc.body, rec.Code, rec.Body, tc.status, tc.contains)
		}
	}
	if len(st.All()) != 0 {
		t.Fatal("a refused request stored a report")
	}
}
