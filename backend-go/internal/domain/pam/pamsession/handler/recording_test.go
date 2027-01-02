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

	"github.com/infisical/api/internal/domain/pam/pamsession/handler"
	"github.com/infisical/api/internal/domain/pam/pamsession/service"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type pamProject struct{}

func (pamProject) PamProjectID(context.Context, uuid.UUID) (string, error) { return "pam-project", nil }

type auditRecorder struct {
	events   []audit.Event
	projects []string
}

func (a *auditRecorder) Record(_ context.Context, _ *auth.Identity, in *audit.RecordInput) {
	a.projects = append(a.projects, in.ProjectID)
	a.events = append(a.events, in.Event)
}

// newSessionsMux serves the session routes over a service that only knows the PAM project, so
// every request it answers is decided before any session is loaded.
func newSessionsMux(t *testing.T, recorder *auditRecorder) *chi.Mux {
	t.Helper()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	gateway := &auth.Identity{Actor: auth.ActorTypeGateway, ActorID: uuid.New(), OrgID: uuid.New(), AuthMode: auth.AuthModeGatewayAccessToken}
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
					next.ServeHTTP(w, req.WithContext(auth.WithIdentity(req.Context(), gateway)))
				})
			}
		},
	}, nil)
	svc := service.New(context.Background(), logger, &service.Deps{Projects: pamProject{}})
	r.Route("/api/v1/pam/sessions", handler.New(svc, recorder, noExports{}, &fakeTickets{}).Register)
	return mux
}

func send(mux *chi.Mux, method, path, body string, headers map[string]string) (int, map[string]any) {
	req := httptest.NewRequest(method, "/api/v1/pam/sessions"+path, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	var out map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	return rec.Code, out
}

var authed = map[string]string{"Authorization": "Bearer x"}

func TestRecordingStorageBackends(t *testing.T) {
	mux := newSessionsMux(t, &auditRecorder{})
	status, body := send(mux, http.MethodGet, "/recording-storage-backends", "", authed)
	backends, _ := body["backends"].([]any)
	if status != http.StatusOK || len(backends) != 3 || backends[0] != "postgres" {
		t.Fatalf("status %d body %v", status, body)
	}
	if status, _ := send(mux, http.MethodGet, "/recording-storage-backends", "", nil); status != http.StatusUnauthorized {
		t.Fatalf("unauthenticated status %d", status)
	}
}

func TestRecordChunkRequiresUploadToken(t *testing.T) {
	recorder := &auditRecorder{}
	mux := newSessionsMux(t, recorder)
	body := `{"chunkIndex":3,"startElapsedMs":0,"endElapsedMs":10,"ciphertextSha256":"ab","ciphertextBytes":2,"iv":"aaaaaaaaaaaaaaaa"}`
	status, res := send(mux, http.MethodPost, "/"+uuid.NewString()+"/chunks", body, authed)
	if status != http.StatusBadRequest || res["message"] != "Missing x-gateway-upload-token header: required for chunk upload" {
		t.Fatalf("status %d body %v", status, res)
	}
	if len(recorder.events) != 1 || recorder.events[0].Type != audit.EventTypePamSessionUploadTokenInvalid || recorder.projects[0] != "pam-project" {
		t.Fatalf("audit %+v", recorder.events)
	}
}

func TestRecordChunkRejectsInvalidBase64(t *testing.T) {
	mux := newSessionsMux(t, &auditRecorder{})
	body := `{"chunkIndex":0,"startElapsedMs":0,"endElapsedMs":10,"ciphertextSha256":"ab","ciphertextBytes":2,"iv":"aaaaaaaaaaaaaaaa","ciphertext":"not base64!"}`
	headers := map[string]string{"Authorization": "Bearer x", "x-gateway-upload-token": "tok"}
	status, res := send(mux, http.MethodPost, "/"+uuid.NewString()+"/chunks", body, headers)
	if status != http.StatusBadRequest || res["message"] != "ciphertext must be valid base64" {
		t.Fatalf("status %d body %v", status, res)
	}
}

func TestPresignedPutValidatesChunkIndex(t *testing.T) {
	mux := newSessionsMux(t, &auditRecorder{})
	headers := map[string]string{"Authorization": "Bearer x", "x-gateway-upload-token": "tok"}
	status, res := send(mux, http.MethodPost, "/"+uuid.NewString()+"/chunks/presigned-put", `{"chunkIndex":-1,"ciphertextBytes":10}`, headers)
	if status != http.StatusUnprocessableEntity || res["error"] != "ValidationFailure" {
		t.Fatalf("status %d body %v", status, res)
	}
}

func TestChunkCiphertextValidatesPath(t *testing.T) {
	mux := newSessionsMux(t, &auditRecorder{})
	status, _ := send(mux, http.MethodGet, "/not-a-uuid/chunks/0/ciphertext", "", authed)
	if status != http.StatusUnprocessableEntity {
		t.Fatalf("status %d", status)
	}
}
