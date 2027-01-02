package handler_test

import (
	"context"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/msautoenrollment/handler"
	"github.com/infisical/api/internal/domain/certificates/msautoenrollment/service"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/ratelimit"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type fakeEnrollments struct{ enabled bool }

func (f *fakeEnrollments) Enabled(context.Context, uuid.UUID, uuid.UUID) (bool, error) {
	return f.enabled, nil
}

func TestSoapRoutes(t *testing.T) {
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	var bucket route.RateLimit
	mux := chi.NewRouter()
	r := route.NewRouter(mux, &route.Hooks{
		WriteError: httpx.NewErrorWriter(logger).Write,
		RateLimit: func(limit route.RateLimit) func(http.Handler) http.Handler {
			return func(next http.Handler) http.Handler {
				return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
					bucket = limit
					next.ServeHTTP(w, req)
				})
			}
		},
	}, nil)
	enrollments := &fakeEnrollments{}
	handler.New(service.New(t.Context(), logger, &service.Deps{Enrollments: enrollments})).Register(r)

	post := func(path, contentType, body string) int {
		req := httptest.NewRequest(http.MethodPost, path, strings.NewReader(body))
		req.Header.Set("Content-Type", contentType)
		res := httptest.NewRecorder()
		mux.ServeHTTP(res, req)
		return res.Code
	}
	ids := "/applications/" + strings.ToUpper(uuid.NewString()) + "/profiles/" + uuid.NewString()
	for _, prefix := range []string{"/cep", "/ces"} {
		enrollments.enabled = false
		if code := post(prefix+ids, "application/soap+xml; charset=utf-8", "<s:Envelope/>"); code != 404 {
			t.Fatalf("%s not enabled: status %d", prefix, code)
		}
		enrollments.enabled = true
		if code := post(prefix+ids, "application/soap+xml; charset=utf-8", "<s:Envelope/>"); code != 501 {
			t.Fatalf("%s: status %d", prefix, code)
		}
		if bucket != ratelimit.MicrosoftAutoenrollmentLimit {
			t.Fatalf("%s: bucket %q", prefix, bucket)
		}
		if code := post(prefix+ids, "text/xml", "<s:Envelope/>"); code != 415 {
			t.Fatalf("%s wrong content type: status %d", prefix, code)
		}
		if code := post(prefix+ids, "application/soap+xml", strings.Repeat("a", 64<<10+1)); code != 413 {
			t.Fatalf("%s oversized: status %d", prefix, code)
		}
		if code := post(prefix+"/applications/nope/profiles/"+uuid.NewString(), "application/soap+xml", "<x/>"); code != 422 {
			t.Fatalf("%s bad id: status %d", prefix, code)
		}
	}
}
