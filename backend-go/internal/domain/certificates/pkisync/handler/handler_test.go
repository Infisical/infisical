package handler_test

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/certificates/pkisync/handler"
	"github.com/infisical/api/internal/domain/certificates/pkisync/models"
	"github.com/infisical/api/internal/domain/certificates/pkisync/service"
	pkisynctest "github.com/infisical/api/internal/domain/certificates/pkisync/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type readOnly struct{}

func (readOnly) Can(action service.Action, _ *service.Subject) bool {
	return action == service.ActionRead
}

type perms struct{}

func (perms) Project(context.Context, *auth.Identity, string) (service.ProjectPermission, error) {
	return readOnly{}, nil
}

func (perms) CertificateRead(context.Context, *auth.Identity, string, uuid.UUID) (service.CertificateRead, error) {
	return service.CertificateRead{Unrestricted: true}, nil
}

func (perms) AllowedOnApplication(context.Context, *auth.Identity, string, uuid.UUID, service.Action) (bool, error) {
	return false, nil
}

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
	store   *pkisynctest.FakeStore
	project string
}

func newHarness(t *testing.T) *harness {
	t.Helper()
	h := &harness{audit: &auditRecorder{}, store: pkisynctest.NewFakeStore(), project: uuid.NewString()}
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	svc := service.New(t.Context(), logger, &service.Deps{Store: h.store, Permission: perms{}})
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
	hd := handler.New(svc, fixedProject{h.project}, h.audit, false)
	r.Route("/api/v1/cert-manager/syncs", hd.RegisterCertManager)
	r.Route("/api/v1/pki/syncs", hd.RegisterDeprecated)
	h.mux = mux
	return h
}

func (h *harness) do(t *testing.T, method, path string, authed bool) (int, map[string]any) {
	t.Helper()
	req := httptest.NewRequest(method, path, nil)
	if authed {
		req.Header.Set("Authorization", "Bearer x")
	}
	rec := httptest.NewRecorder()
	h.mux.ServeHTTP(rec, req)
	var out map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	return rec.Code, out
}

func TestOptions(t *testing.T) {
	h := newHarness(t)
	status, out := h.do(t, http.MethodGet, "/api/v1/cert-manager/syncs/options", true)
	require.Equal(t, http.StatusOK, status)
	options := out["pkiSyncOptions"].([]any)
	require.Len(t, options, len(models.Destinations()))
	first := options[0].(map[string]any)
	require.Equal(t, "AWS Certificate Manager", first["name"])
	require.Equal(t, "aws", first["connection"])
}

func TestMissingToken(t *testing.T) {
	h := newHarness(t)
	status, out := h.do(t, http.MethodGet, "/api/v1/cert-manager/syncs", false)
	require.Equal(t, http.StatusUnauthorized, status)
	require.Equal(t, "Token missing", out["message"])
}

func TestListAndGet(t *testing.T) {
	h := newHarness(t)
	s := pkisynctest.NewSync(h.project, "chef-sync", models.DestChef, time.Now())
	h.store.AddSync(s)
	h.store.AddSync(pkisynctest.NewSync(uuid.NewString(), "elsewhere", models.DestChef, time.Now()))

	status, out := h.do(t, http.MethodGet, "/api/v1/cert-manager/syncs", true)
	require.Equal(t, http.StatusOK, status)
	require.Len(t, out["pkiSyncs"], 1)

	status, out = h.do(t, http.MethodGet, "/api/v1/pki/syncs/chef", true)
	require.Equal(t, http.StatusOK, status)
	require.Len(t, out["pkiSyncs"], 1)

	status, out = h.do(t, http.MethodGet, "/api/v1/cert-manager/syncs/azure-key-vault", true)
	require.Equal(t, http.StatusOK, status)
	require.Empty(t, out["pkiSyncs"])

	status, out = h.do(t, http.MethodGet, "/api/v1/cert-manager/syncs/"+s.ID.String(), true)
	require.Equal(t, http.StatusOK, status)
	require.Equal(t, "chef-sync", out["name"])
	require.Nil(t, out["description"])
	require.Nil(t, out["filters"])
	require.Contains(t, out, "lastSyncedAt")
	require.Equal(t, handler.AuditGet, h.audit.events[len(h.audit.events)-1].Type)
}

func TestGetNotFound(t *testing.T) {
	h := newHarness(t)
	id := uuid.NewString()
	status, out := h.do(t, http.MethodGet, "/api/v1/cert-manager/syncs/"+id, true)
	require.Equal(t, http.StatusNotFound, status)
	require.Equal(t, `Could not find PKI Sync with ID "`+id+`"`, out["message"])
	require.Empty(t, h.audit.events)
}

func TestCertificates(t *testing.T) {
	h := newHarness(t)
	s := pkisynctest.NewSync(h.project, "certs", models.DestChef, time.Now())
	h.store.AddSync(s)
	h.store.AddCertificate(pkisynctest.NewLink(s.ID, "a.example.com", time.Now()))
	status, out := h.do(t, http.MethodGet, "/api/v1/cert-manager/syncs/"+s.ID.String()+"/certificates?limit=5", true)
	require.Equal(t, http.StatusOK, status)
	require.EqualValues(t, 1, out["totalCount"])
	cert := out["certificates"].([]any)[0].(map[string]any)
	require.Equal(t, "pending", cert["syncStatus"])
	require.Equal(t, "a.example.com", cert["certificateCommonName"])
	require.Nil(t, cert["syncMetadata"])
	require.NotContains(t, cert, "lastSyncMessage")

	status, _ = h.do(t, http.MethodGet, "/api/v1/cert-manager/syncs/"+s.ID.String()+"/certificates?limit=500", true)
	require.Equal(t, http.StatusUnprocessableEntity, status)
}

func TestUnportedWritesAnswer501(t *testing.T) {
	h := newHarness(t)
	status, _ := h.do(t, http.MethodPost, "/api/v1/cert-manager/syncs/chef", true)
	require.Equal(t, http.StatusNotImplemented, status)
	status, _ = h.do(t, http.MethodPost, "/api/v1/cert-manager/syncs/nutanix-prism-central/"+uuid.NewString()+"/remove-certificates", true)
	require.Equal(t, http.StatusNotFound, status)
}
