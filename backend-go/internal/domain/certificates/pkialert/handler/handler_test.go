package handler_test

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/certificates/pkialert/handler"
	"github.com/infisical/api/internal/domain/certificates/pkialert/models"
	"github.com/infisical/api/internal/domain/certificates/pkialert/service"
	pkialerttest "github.com/infisical/api/internal/domain/certificates/pkialert/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type allowAll struct{}

func (allowAll) AssertProject(context.Context, *auth.Identity, string, service.Action) error {
	return nil
}
func (allowAll) AssertApplication(context.Context, *auth.Identity, string, uuid.UUID, service.Action) error {
	return nil
}

type plainVault struct{}

func (plainVault) Open(_ context.Context, _ string, sealed []byte) ([]byte, error) {
	return sealed, nil
}

type projects struct{}

func (projects) OrgID(context.Context, string) (*uuid.UUID, error) {
	id := uuid.New()
	return &id, nil
}
func (projects) ApplicationName(context.Context, uuid.UUID) (*string, error) { return nil, nil } //nolint:nilnil // no application

type noWebhooks struct{}

func (noWebhooks) Send(context.Context, service.WebhookDelivery) error { return nil }

type fixedProject struct{ id string }

func (p fixedProject) Resolve(_ context.Context, _ *auth.Identity, explicit, _ string) (string, error) {
	if explicit != "" {
		return explicit, nil
	}
	return p.id, nil
}

type auditRecorder struct{ events []handler.AuditEvent }

func (a *auditRecorder) Record(_ context.Context, _ *auth.Identity, event handler.AuditEvent) error {
	a.events = append(a.events, event)
	return nil
}

type harness struct {
	mux     http.Handler
	audit   *auditRecorder
	store   *pkialerttest.FakeStore
	project string
}

func newHarness(t *testing.T) *harness {
	t.Helper()
	h := &harness{audit: &auditRecorder{}, store: pkialerttest.NewFakeStore(), project: uuid.NewString()}
	svc := service.New(t.Context(), slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{
		Store: h.store, Permission: allowAll{}, Vault: plainVault{}, Projects: projects{}, Webhooks: noWebhooks{},
	})
	actor := &auth.Identity{ActorID: uuid.New(), OrgID: uuid.New()}
	ew := httpx.NewErrorWriter(slog.New(slog.NewTextHandler(io.Discard, nil)))
	mux := chi.NewRouter()
	r := route.NewRouter(mux, &route.Hooks{
		WriteError: ew.Write,
		Auth: func(route.AuthSpec) func(http.Handler) http.Handler {
			return func(next http.Handler) http.Handler {
				return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
					if req.Header.Get("Authorization") == "" {
						ew.Write(w, req, errutil.Unauthorized("Token missing"))
						return
					}
					next.ServeHTTP(w, req.WithContext(auth.WithIdentity(req.Context(), actor)))
				})
			}
		},
	}, nil)
	hd := handler.New(svc, fixedProject{h.project}, h.audit)
	r.Route("/api/v1/cert-manager/alerts", hd.RegisterV1)
	r.Route("/api/v2/pki/alerts", hd.RegisterV2)
	h.mux = mux
	return h
}

func (h *harness) do(t *testing.T, method, path, body string) (int, map[string]any) {
	t.Helper()
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	req.Header.Set("Authorization", "Bearer x")
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	h.mux.ServeHTTP(rec, req)
	var out map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	return rec.Code, out
}

func (h *harness) seedWebhookAlert(t *testing.T) models.Record {
	rec := pkialerttest.NewAlert(h.project, "expiring", models.EventExpiration, time.Now())
	rec.Channels[0].Type = models.ChannelWebhook
	rec.Channels[0].PlainConfig = []byte(`{"url":"https://example.com/hook","signingSecret":"s3cret"}`)
	h.store.AddAlert(t, rec)
	return rec
}

func TestAlertRoutes_GetRedactsSigningSecretAndAudits(t *testing.T) {
	h := newHarness(t)
	rec := h.seedWebhookAlert(t)
	status, out := h.do(t, http.MethodGet, "/api/v1/cert-manager/alerts/"+rec.ID.String(), "")
	require.Equal(t, http.StatusOK, status, "%v", out)
	alert := out["alert"].(map[string]any)
	require.Equal(t, "expiring", alert["name"])
	require.Equal(t, h.project, alert["projectId"])
	require.Nil(t, alert["applicationId"])
	cfg := alert["channels"].([]any)[0].(map[string]any)["config"].(map[string]any)
	require.Equal(t, map[string]any{"url": "https://example.com/hook", "hasSigningSecret": true}, cfg)
	require.Len(t, h.audit.events, 1)
	require.Equal(t, handler.AuditGet, h.audit.events[0].Type)
}

func TestAlertRoutes_List(t *testing.T) {
	h := newHarness(t)
	h.seedWebhookAlert(t)
	status, out := h.do(t, http.MethodGet, "/api/v2/pki/alerts", "")
	require.Equal(t, http.StatusOK, status, "%v", out)
	require.EqualValues(t, 1, out["total"])
	listed := out["alerts"].([]any)[0].(map[string]any)
	require.Contains(t, listed, "lastRun")
	require.Contains(t, listed, "projectId")

	status, out = h.do(t, http.MethodGet, "/api/v1/cert-manager/alerts?limit=101", "")
	require.Equal(t, http.StatusUnprocessableEntity, status, "%v", out)
}

func TestAlertRoutes_DeleteThenNotFound(t *testing.T) {
	h := newHarness(t)
	rec := h.seedWebhookAlert(t)
	path := "/api/v1/cert-manager/alerts/" + rec.ID.String()
	status, out := h.do(t, http.MethodDelete, path, "")
	require.Equal(t, http.StatusOK, status, "%v", out)
	require.Equal(t, rec.ID.String(), out["alert"].(map[string]any)["id"])
	require.Equal(t, handler.AuditDelete, h.audit.events[0].Type)

	status, out = h.do(t, http.MethodGet, path, "")
	require.Equal(t, http.StatusNotFound, status)
	require.Equal(t, "Alert with ID '"+rec.ID.String()+"' not found", out["message"])
}

func TestAlertRoutes_LegacyWritesBlocked(t *testing.T) {
	h := newHarness(t)
	rec := h.seedWebhookAlert(t)
	body := `{"name":"new-alert","eventType":"expiration","alertBefore":"30d","filters":[],"enabled":true,` +
		`"channels":[{"channelType":"email","config":{"recipients":["a@example.com"]},"enabled":true}]}`
	for _, tc := range []struct{ method, path string }{
		{http.MethodPost, "/api/v1/cert-manager/alerts"},
		{http.MethodPatch, "/api/v2/pki/alerts/" + rec.ID.String()},
	} {
		status, out := h.do(t, tc.method, tc.path, body)
		require.Equal(t, http.StatusBadRequest, status, "%v", out)
		require.Equal(t, service.ErrLegacyWritesBlocked.Message, out["message"])
	}
	require.Equal(t, 1, h.store.Len())
	require.Empty(t, h.audit.events)
}

func TestAlertRoutes_MissingToken(t *testing.T) {
	h := newHarness(t)
	req := httptest.NewRequest(http.MethodGet, "/api/v1/cert-manager/alerts", nil)
	rec := httptest.NewRecorder()
	h.mux.ServeHTTP(rec, req)
	require.Equal(t, http.StatusUnauthorized, rec.Code)
}
