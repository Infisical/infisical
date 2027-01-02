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

	"github.com/infisical/api/internal/domain/certificates/certauthority/handler"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
)

func newMux(t *testing.T) http.Handler {
	t.Helper()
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
					next.ServeHTTP(w, req.WithContext(auth.WithIdentity(req.Context(), &auth.Identity{ActorID: uuid.New(), OrgID: uuid.New()})))
				})
			}
		},
	}, nil)
	h := handler.New(nil, nil, nil)
	r.Route("/api/v1/pki/ca", h.RegisterLegacy)
	r.Route("/api/v1/pki/ca/internal", h.RegisterDeprecatedInternal)
	r.Route("/api/v2/pki/ca", h.RegisterV2)
	r.Route("/api/v1/cert-manager/ca", h.RegisterGeneric)
	r.Route("/api/v1/cert-manager/crl", h.RegisterCrl)
	r.Route("/api/v1/cert-manager/ocsp", h.RegisterOcsp)
	return mux
}

func call(t *testing.T, mux http.Handler, method, path string, authed bool) (int, map[string]any) {
	t.Helper()
	req := httptest.NewRequest(method, path, strings.NewReader("{}"))
	req.Header.Set("Content-Type", "application/json")
	if authed {
		req.Header.Set("Authorization", "Bearer x")
	}
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	var out map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	return rec.Code, out
}

func TestUnportedRoutesAnswerNotImplemented(t *testing.T) {
	mux := newMux(t)
	id := uuid.NewString()
	for _, tc := range []struct{ method, path string }{
		{http.MethodPost, "/api/v1/pki/ca/" + id + "/issue-certificate"},
	} {
		status, body := call(t, mux, tc.method, tc.path, true)
		require.Equal(t, http.StatusNotImplemented, status, "%s %s: %v", tc.method, tc.path, body)
	}
}

func TestOcspIsPublic(t *testing.T) {
	mux := newMux(t)
	for _, tc := range []struct{ method, path string }{
		{http.MethodPost, "/api/v1/cert-manager/ocsp/" + uuid.NewString()},
		{http.MethodGet, "/api/v1/cert-manager/ocsp/not-a-uuid/MEMwQTA"},
	} {
		req := httptest.NewRequest(tc.method, tc.path, nil)
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		require.Equal(t, http.StatusOK, rec.Code, tc.path)
		require.Equal(t, "application/ocsp-response", rec.Header().Get("Content-Type"))
		require.Equal(t, []byte{0x30, 0x03, 0x0a, 0x01, 0x01}, rec.Body.Bytes(), "malformedRequest")
	}
}

func TestCaRoutesRequireAuth(t *testing.T) {
	mux := newMux(t)
	for _, path := range []string{"/api/v1/pki/ca/" + uuid.NewString(), "/api/v1/cert-manager/ca/internal/" + uuid.NewString()} {
		status, _ := call(t, mux, http.MethodGet, path, false)
		require.Equal(t, http.StatusUnauthorized, status, path)
	}
}

func TestGenericCreateRejectsReadOnlyConfiguration(t *testing.T) {
	mux := newMux(t)
	req := httptest.NewRequest(http.MethodPost, "/api/v1/cert-manager/ca/internal/", strings.NewReader(
		`{"projectId":"p","name":"ca","status":"active","configuration":{"type":"root","commonName":"x","externalKeyId":"k"}}`))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer x")
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	require.Equal(t, http.StatusUnprocessableEntity, rec.Code, rec.Body.String())
}

type recordingProjects struct{ explicit, cookie string }

func (p *recordingProjects) Resolve(_ context.Context, _ *auth.Identity, explicit, cookie string) (string, error) {
	p.explicit, p.cookie = explicit, cookie
	return "", errutil.BadRequest("Invalid Certificate Manager project.")
}

func TestGenericListResolvesTheCertManagerProject(t *testing.T) {
	ew := httpx.NewErrorWriter(slog.New(slog.NewTextHandler(io.Discard, nil)))
	mux := chi.NewRouter()
	orgID := uuid.New()
	r := route.NewRouter(mux, &route.Hooks{
		WriteError: ew.Write,
		Auth: func(route.AuthSpec) func(http.Handler) http.Handler {
			return func(next http.Handler) http.Handler {
				return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
					next.ServeHTTP(w, req.WithContext(auth.WithIdentity(req.Context(), &auth.Identity{ActorID: uuid.New(), OrgID: orgID})))
				})
			}
		},
	}, nil)
	projects := &recordingProjects{}
	r.Route("/api/v1/cert-manager/ca", handler.New(nil, projects, nil).RegisterGeneric)

	req := httptest.NewRequest(http.MethodGet, "/api/v1/cert-manager/ca/internal/", nil)
	req.AddCookie(&http.Cookie{Name: "infisical-cm-active-project-" + orgID.String(), Value: "from-cookie"})
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	require.Equal(t, http.StatusBadRequest, rec.Code, rec.Body.String())
	require.Equal(t, "", projects.explicit)
	require.Equal(t, "from-cookie", projects.cookie)

	rec = httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/cert-manager/ca/internal/?projectId=p-1", nil))
	require.Equal(t, "p-1", projects.explicit)
}

func TestSigningConfigBodiesAreValidatedBeforeTheService(t *testing.T) {
	mux := newMux(t)
	base := "/api/v1/cert-manager/ca/internal/" + uuid.NewString()
	for _, tc := range []struct{ method, path, body string }{
		{http.MethodPost, base + "/signing-config", `{"type":"unknown"}`},
		{http.MethodPost, base + "/signing-config", `{"type":"venafi","destinationConfig":{"applicationId":"` + uuid.NewString() + `","issuingTemplateId":"` + uuid.NewString() + `"}}`},
		{http.MethodPost, base + "/signing-config", `{"type":"adcs","appConnectionId":"` + uuid.NewString() + `","destinationConfig":{"template":"a\nb"}}`},
		{http.MethodPost, base + "/signing-config", `{"type":"internal","parentCaId":"not-a-uuid"}`},
		{http.MethodPatch, base + "/signing-config", `{"destinationConfig":{"template":"SubCA","extra":1}}`},
		{http.MethodPatch, base + "/signing-config", `{"destinationConfig":{"template":"SubCA","caName":"x","validityPeriod":3}}`},
		{http.MethodPatch, base + "/auto-renewal", `{"autoRenewalDaysBeforeExpiry":0}`},
		{http.MethodPost, base + "/install-certificate-venafi", `{"maxPathLength":-2}`},
	} {
		req := httptest.NewRequest(tc.method, tc.path, strings.NewReader(tc.body))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer x")
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		require.Equal(t, http.StatusUnprocessableEntity, rec.Code, "%s %s: %s", tc.method, tc.body, rec.Body.String())
	}
}
