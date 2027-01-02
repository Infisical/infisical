package handler_test

import (
	"bytes"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/scep/handler"
	"github.com/infisical/api/internal/domain/certificates/scep/models"
	"github.com/infisical/api/internal/domain/certificates/scep/service"
	sceptest "github.com/infisical/api/internal/domain/certificates/scep/testing"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
)

func newServer(t *testing.T) (http.Handler, uuid.UUID) {
	t.Helper()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	store := sceptest.NewFakeStore()
	profileID, configID := uuid.New(), uuid.New()
	store.PutConfig(models.Config{ID: configID})
	store.PutProfile(models.Profile{ID: profileID, EnrollmentType: "scep", ConfigID: &configID})
	svc := service.New(t.Context(), logger, &service.Deps{Store: store})

	writer := httpx.NewErrorWriter(logger)
	mux := chi.NewRouter()
	r := route.NewRouter(mux, &route.Hooks{
		Auth: func(route.AuthSpec) func(http.Handler) http.Handler {
			return func(http.Handler) http.Handler {
				return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
					writer.Write(w, req, errutil.Unauthorized("Authentication required"))
				})
			}
		},
		WriteError: writer.Write,
	}, nil)
	r.Route("/scep", handler.New(svc).Register)
	return mux, profileID
}

func do(h http.Handler, method, path, contentType string, body []byte) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, bytes.NewReader(body))
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	res := httptest.NewRecorder()
	h.ServeHTTP(res, req)
	return res
}

func wantError(t *testing.T, res *httptest.ResponseRecorder, status int, message string) {
	t.Helper()
	var body struct {
		Message any `json:"message"`
	}
	_ = json.Unmarshal(res.Body.Bytes(), &body)
	if res.Code != status || (message != "" && body.Message != message) {
		t.Fatalf("status = %d body = %s, want %d %q", res.Code, res.Body, status, message)
	}
}

func TestGetOperations(t *testing.T) {
	h, profileID := newServer(t)
	base := "/scep/" + profileID.String() + "/pkiclient.exe"

	res := do(h, http.MethodGet, base+"?operation=GetCACaps", "", nil)
	if res.Code != 200 || res.Header().Get("Content-Type") != "text/plain" || res.Body.String() != models.Capabilities(false) {
		t.Fatalf("GetCACaps: %d %q %q", res.Code, res.Header().Get("Content-Type"), res.Body)
	}
	wantError(t, do(h, http.MethodGet, base+"?operation=Nope", "", nil), 400, "Unsupported SCEP operation: Nope")
	wantError(t, do(h, http.MethodGet, base+"?operation=PKIOperation", "", nil), 400, "Missing message parameter for PKIOperation")
	wantError(t, do(h, http.MethodGet, base+"?operation=PKIOperation&message=AAAA", "", nil), 400, "SCEP enrollment requires a Certificate Authority")
	wantError(t, do(h, http.MethodGet, base+"?operation=GetCACert", "", nil), 400, "SCEP enrollment requires a Certificate Authority")
	wantError(t, do(h, http.MethodGet, base, "", nil), 422, "")
	wantError(t, do(h, http.MethodGet, "/scep/"+uuid.NewString()+"/pkiclient.exe?operation=GetCACaps", "", nil), 404, "SCEP profile not found")
}

func TestPostOperation(t *testing.T) {
	h, profileID := newServer(t)
	path := "/scep/" + profileID.String() + "/pkiclient.exe?operation=PKIOperation"

	wantError(t, do(h, http.MethodPost, path, "application/x-pki-message", nil), 400, "Empty PKIOperation request body")
	wantError(t, do(h, http.MethodPost, path, "application/json", []byte("{}")), 415, "")
	wantError(t, do(h, http.MethodPost, path, "application/octet-stream", bytes.Repeat([]byte{1}, 64<<10+1)), 413, "")
	wantError(t, do(h, http.MethodPost, path, "", []byte{0x30}), 400, "SCEP enrollment requires a Certificate Authority")
	wantError(t, do(h, http.MethodPost, path, "application/octet-stream", []byte{0x30}), 400, "SCEP enrollment requires a Certificate Authority")
}

func TestChallengeRequiresAuth(t *testing.T) {
	h, profileID := newServer(t)
	wantError(t, do(h, http.MethodPost, "/scep/"+profileID.String()+"/challenge", "", nil), 401, "")
	path := "/scep/applications/" + uuid.NewString() + "/profiles/" + profileID.String() + "/challenge"
	wantError(t, do(h, http.MethodPost, path, "", nil), 401, "")
}
