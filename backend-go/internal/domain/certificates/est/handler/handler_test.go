package handler_test

import (
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/est/handler"
	"github.com/infisical/api/internal/domain/certificates/est/service"
	esttest "github.com/infisical/api/internal/domain/certificates/est/testing"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
)

func newServer(t *testing.T) http.Handler {
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	svc := service.New(t.Context(), logger, &service.Deps{Store: esttest.NewFakeStore()})
	mux := chi.NewRouter()
	r := route.NewRouter(mux, &route.Hooks{WriteError: httpx.NewErrorWriter(logger).Write}, nil)
	r.Route("/.well-known/est", handler.New(svc, "").Register)
	return mux
}

func post(h http.Handler, path, contentType, body string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodPost, path, strings.NewReader(body))
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	res := httptest.NewRecorder()
	h.ServeHTTP(res, req)
	return res
}

func TestEnrollWithoutCredentialsIsBasicChallenge(t *testing.T) {
	h := newServer(t)
	paths := []string{
		"/.well-known/est/" + uuid.NewString() + "/simpleenroll",
		"/.well-known/est/applications/" + strings.ToUpper(uuid.NewString()) + "/profiles/" + uuid.NewString() + "/simplereenroll",
	}
	for _, path := range paths {
		res := post(h, path, "application/pkcs10", "MIIB")
		if res.Code != 401 || res.Header().Get("WWW-Authenticate") != `Basic realm="infisical"` || res.Body.Len() != 0 {
			t.Fatalf("%s: %d %v %q", path, res.Code, res.Header(), res.Body)
		}
	}
}

func TestEnrollRejectsRequestShape(t *testing.T) {
	h := newServer(t)
	path := "/.well-known/est/" + uuid.NewString() + "/simpleenroll"
	if res := post(h, path, "application/json", "{}"); res.Code != 415 || res.Body.String() != "Content-Type must be application/pkcs10" {
		t.Fatalf("content type: %d %q", res.Code, res.Body)
	}
	if res := post(h, path, "application/pkcs10", strings.Repeat("A", 1<<20+1)); res.Code != 413 {
		t.Fatalf("oversized: %d", res.Code)
	}
	if res := post(h, "/.well-known/est/applications/nope/profiles/"+uuid.NewString()+"/simpleenroll", "application/pkcs10", "MIIB"); res.Code != 422 {
		t.Fatalf("bad uuid: %d", res.Code)
	}
}
