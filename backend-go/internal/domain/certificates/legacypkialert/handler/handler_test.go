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

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/certificates/legacypkialert/handler"
	"github.com/infisical/api/internal/domain/certificates/legacypkialert/service"
	legacypkialerttest "github.com/infisical/api/internal/domain/certificates/legacypkialert/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type allowAll struct{}

func (allowAll) AssertProject(context.Context, *auth.Identity, string, service.Action) error {
	return nil
}

type oneCollection struct {
	id      uuid.UUID
	project string
}

func (c oneCollection) ProjectOf(_ context.Context, id uuid.UUID) (*string, error) {
	if id != c.id {
		return nil, nil //nolint:nilnil // absent collection
	}
	return &c.project, nil
}

type anyProject struct{}

func (anyProject) Resolve(_ context.Context, _ *auth.Identity, explicit, _ string) (string, error) {
	return explicit, nil
}

type auditRecorder struct{ events []handler.AuditEvent }

func (a *auditRecorder) Record(_ context.Context, _ *auth.Identity, event handler.AuditEvent) error {
	a.events = append(a.events, event)
	return nil
}

type harness struct {
	mux        http.Handler
	audit      *auditRecorder
	store      *legacypkialerttest.FakeStore
	project    string
	collection uuid.UUID
}

func newHarness(t *testing.T) *harness {
	t.Helper()
	h := &harness{audit: &auditRecorder{}, store: legacypkialerttest.NewFakeStore(), project: uuid.NewString(), collection: uuid.New()}
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	svc := service.New(t.Context(), logger, &service.Deps{Store: h.store, Permission: allowAll{}, Collections: oneCollection{h.collection, h.project}})
	actor := &auth.Identity{ActorID: uuid.New(), OrgID: uuid.New()}
	ew := httpx.NewErrorWriter(logger)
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
	r.Route("/api/v1/pki/alerts", handler.New(svc, anyProject{}, h.audit).Register)
	h.mux = mux
	return h
}

func (h *harness) do(t *testing.T, method, path, body string, authed bool) (int, map[string]any) {
	t.Helper()
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	if authed {
		req.Header.Set("Authorization", "Bearer x")
	}
	rec := httptest.NewRecorder()
	h.mux.ServeHTTP(rec, req)
	var out map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	return rec.Code, out
}

func (h *harness) createBody(emails string) string {
	return `{"projectId":"` + h.project + `","pkiCollectionId":"` + h.collection.String() + `","name":" expiry ","alertBeforeDays":30,"emails":` + emails + `}`
}

func TestCreateGetUpdateDelete(t *testing.T) {
	h := newHarness(t)
	status, out := h.do(t, http.MethodPost, "/api/v1/pki/alerts", h.createBody(`["a@example.com"," b@example.com "]`), true)
	require.Equal(t, http.StatusOK, status, "%v", out)
	require.Equal(t, "expiry", out["name"])
	require.Equal(t, "a@example.com,b@example.com", out["recipientEmails"])
	id := out["id"].(string)

	status, out = h.do(t, http.MethodPatch, "/api/v1/pki/alerts/"+id, `{"alertBeforeDays":5}`, true)
	require.Equal(t, http.StatusOK, status, "%v", out)
	require.EqualValues(t, 5, out["alertBeforeDays"])

	status, out = h.do(t, http.MethodGet, "/api/v1/pki/alerts/"+id, "", true)
	require.Equal(t, http.StatusOK, status)
	require.EqualValues(t, 5, out["alertBeforeDays"])

	status, _ = h.do(t, http.MethodDelete, "/api/v1/pki/alerts/"+id, "", true)
	require.Equal(t, http.StatusOK, status)
	require.Zero(t, h.store.Len())
	require.Equal(t, []handler.AuditEventType{handler.AuditCreate, handler.AuditUpdate, handler.AuditGet, handler.AuditDelete},
		[]handler.AuditEventType{h.audit.events[0].Type, h.audit.events[1].Type, h.audit.events[2].Type, h.audit.events[3].Type})
}

func TestCreateRejectsInvalidEmails(t *testing.T) {
	h := newHarness(t)
	status, out := h.do(t, http.MethodPost, "/api/v1/pki/alerts", h.createBody(`["not-an-email"]`), true)
	require.Equal(t, http.StatusUnprocessableEntity, status)
	require.Contains(t, toJSON(out), "Invalid email address")
	status, out = h.do(t, http.MethodPost, "/api/v1/pki/alerts", h.createBody(`[]`), true)
	require.Equal(t, http.StatusUnprocessableEntity, status)
	require.Contains(t, toJSON(out), "You must specify at least 1 email")
	require.Zero(t, h.store.Len())
}

func TestMissingTokenAndNotFound(t *testing.T) {
	h := newHarness(t)
	status, _ := h.do(t, http.MethodGet, "/api/v1/pki/alerts/"+uuid.NewString(), "", false)
	require.Equal(t, http.StatusUnauthorized, status)
	status, out := h.do(t, http.MethodGet, "/api/v1/pki/alerts/not-a-uuid", "", true)
	require.Equal(t, http.StatusNotFound, status)
	require.Equal(t, "Alert with ID 'not-a-uuid' not found", out["message"])
}

func toJSON(v any) string {
	b, _ := json.Marshal(v)
	return string(b)
}
