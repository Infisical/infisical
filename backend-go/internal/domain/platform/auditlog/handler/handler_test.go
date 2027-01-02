package handler_test

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/auditlog/handler"
	"github.com/infisical/api/internal/domain/platform/auditlog/models"
	"github.com/infisical/api/internal/domain/platform/auditlog/service"
	auditlogtest "github.com/infisical/api/internal/domain/platform/auditlog/testing"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type allowAll struct{}

func (allowAll) AssertOrgRead(context.Context, *auth.Identity) error             { return nil }
func (allowAll) AssertProjectRead(context.Context, *auth.Identity, string) error { return nil }
func (allowAll) IncludesAuditLogs(context.Context, string) (bool, error)         { return true, nil }

type recorder struct {
	events []auditlog.EventType
	inputs []*auditlog.RecordInput
}

func (r *recorder) Record(_ context.Context, _ *auth.Identity, in *auditlog.RecordInput) {
	r.events = append(r.events, in.Event.Type)
	r.inputs = append(r.inputs, in)
}

type fixture struct {
	mux      *chi.Mux
	logs     *auditlogtest.FakeStore
	recorder *recorder
	actor    *auth.Identity
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	f := &fixture{mux: chi.NewRouter(), logs: auditlogtest.NewFakeStore(), recorder: &recorder{}, actor: &auth.Identity{OrgID: uuid.New()}}
	hooks := &route.Hooks{
		Auth: func(route.AuthSpec) func(http.Handler) http.Handler {
			return func(next http.Handler) http.Handler {
				return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					next.ServeHTTP(w, r.WithContext(auth.WithIdentity(r.Context(), f.actor)))
				})
			}
		},
		WriteError: httpx.NewErrorWriter(slog.New(slog.DiscardHandler)).Write,
	}
	router := route.NewRouter(f.mux, hooks, route.NewSpec())
	// Another capability owning the same prefixes must not hide these routes.
	router.Route("/api/v1/organization", func(*route.Router) {})
	router.Route("/api/v1/workspace", func(*route.Router) {})

	storage := service.NewStorage(slog.New(slog.DiscardHandler), &service.StorageDeps{
		Logs: f.logs, Access: allowAll{}, GenerationDisabled: true, StorageDisabled: func(context.Context) bool { return false },
	})
	h := handler.New(service.NewQuery(&service.QueryDeps{Logs: f.logs, Access: allowAll{}, Plan: allowAll{}}), storage, f.recorder)
	h.RegisterOrganization(router, "/api/v1/organization")
	h.RegisterDeprecatedProject(router, "/api/v1/workspace")
	return f
}

func (f *fixture) get(t *testing.T, url string) (status int, body map[string]any) {
	t.Helper()
	res := httptest.NewRecorder()
	f.mux.ServeHTTP(res, httptest.NewRequestWithContext(context.Background(), http.MethodGet, url, http.NoBody))
	body = map[string]any{}
	require.NoError(t, json.Unmarshal(res.Body.Bytes(), &body), res.Body.String())
	return res.Code, body
}

func (f *fixture) seed(t *testing.T, projectID string) {
	t.Helper()
	require.NoError(t, f.logs.InsertBatch(context.Background(), []*models.Log{{
		ID: uuid.NewString(), OrgID: f.actor.OrgID.String(), ProjectID: projectID, Actor: "user",
		ActorMetadata: map[string]any{"userId": "u1"}, EventType: string(auditlog.EventTypeGetSecrets),
		EventMetadata: map[string]any{"environment": "dev"}, CreatedAt: time.Now().Add(-time.Minute),
		ExpiresAt: time.Now().AddDate(0, 1, 0), IPAddress: "1.2.3.4",
	}}))
}

func TestListOrganizationAuditLogs_ReturnsEventAndActorAndRecordsTheView(t *testing.T) {
	f := newFixture(t)
	f.seed(t, "")

	status, body := f.get(t, "/api/v1/organization/audit-logs")
	require.Equal(t, http.StatusOK, status)
	logs, ok := body["auditLogs"].([]any)
	require.True(t, ok)
	require.Len(t, logs, 1)
	log, ok := logs[0].(map[string]any)
	require.True(t, ok)
	require.Equal(t, map[string]any{"type": "get-secrets", "class": "data-access", "metadata": map[string]any{"environment": "dev"}}, log["event"])
	require.Equal(t, map[string]any{"type": "user", "metadata": map[string]any{"userId": "u1"}}, log["actor"])
	require.Equal(t, log["createdAt"], log["updatedAt"])
	require.Equal(t, "1.2.3.4", log["ipAddress"])
	require.Nil(t, log["projectId"])
	require.Contains(t, log, "userAgent")
	require.NotContains(t, log, "eventType")
	require.Equal(t, []auditlog.EventType{auditlog.EventTypeViewAuditLogs}, f.recorder.events)

	_, _ = f.get(t, "/api/v1/organization/audit-logs?offset=20")
	require.Len(t, f.recorder.events, 1, "only the first page records a view")
}

func TestListOrganizationAuditLogs_RejectsBadFilters(t *testing.T) {
	f := newFixture(t)
	for _, query := range []string{
		"eventType=not-an-event",
		"eventClass=everything",
		"actorType=robot",
		"limit=1001",
		"startDate=2026-03-02T00:00:00Z&endDate=2026-03-01T00:00:00Z",
		"startDate=2026-01-01T00:00:00Z&endDate=2026-06-01T00:00:00Z",
	} {
		status, body := f.get(t, "/api/v1/organization/audit-logs?"+query)
		require.Equal(t, http.StatusUnprocessableEntity, status, query)
		require.Equal(t, "ValidationFailure", body["error"], query)
	}
	require.Empty(t, f.recorder.events)
}

func TestCountOrganizationAuditLogs_CountsMatches(t *testing.T) {
	f := newFixture(t)
	f.seed(t, "")
	f.seed(t, "")

	status, body := f.get(t, "/api/v1/organization/audit-logs/count?eventType=get-secrets,get-secrets")
	require.Equal(t, http.StatusOK, status)
	require.Equal(t, map[string]any{"count": float64(2), "truncated": false}, body)
}

func TestListProjectAuditLogsDeprecated_OmitsTheEventClass(t *testing.T) {
	f := newFixture(t)
	f.seed(t, "p1")
	f.seed(t, "p2")

	status, body := f.get(t, "/api/v1/workspace/p1/audit-logs")
	require.Equal(t, http.StatusOK, status)
	logs, ok := body["auditLogs"].([]any)
	require.True(t, ok)
	require.Len(t, logs, 1)
	log, ok := logs[0].(map[string]any)
	require.True(t, ok)
	require.Equal(t, map[string]any{"type": "get-secrets", "metadata": map[string]any{"environment": "dev"}}, log["event"])
	require.Equal(t, "p1", log["projectId"])
}
