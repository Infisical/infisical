package handler_test

import (
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/announcement/handler"
	"github.com/infisical/api/internal/domain/platform/announcement/models"
	"github.com/infisical/api/internal/domain/platform/announcement/service"
	announcementtest "github.com/infisical/api/internal/domain/platform/announcement/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
)

const root = "/api/v1/announcement"

type request func(method, path, token, body string) *httptest.ResponseRecorder

func newServer(t *testing.T) request {
	t.Helper()
	id := uuid.New()
	f := announcementtest.NewFakeStore(map[uuid.UUID]models.UserState{id: {CreatedAt: time.Now().Add(-8 * 24 * time.Hour)}})
	bundle := fstest.MapFS{
		"announcements.json":   {Data: []byte(`[{"id":"feature","title":"New feature","body":"Details","published":"2026-01-01","imageUrl":"/api/v1/announcement/assets/sample.PNG","link":"data:text/html,hello"}]`)},
		"images/sample.PNG":    {Data: []byte("image-bytes")},
		"images/other.unknown": {Data: []byte("other-bytes")},
		"images/not.valid.png": {Data: []byte("not served")},
	}
	logger := slog.New(slog.DiscardHandler)
	writer := httpx.NewErrorWriter(logger).Write
	svc := service.New(t.Context(), logger, &service.Deps{Users: f, Bundle: bundle, Enabled: true})
	mux := chi.NewRouter()
	base := route.NewRouter(mux, &route.Hooks{WriteError: writer, Auth: func(spec route.AuthSpec) func(http.Handler) http.Handler {
		require.Equal(t, route.Auth(auth.AuthModeJWT), spec)
		return func(next http.Handler) http.Handler {
			return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				token := r.Header.Get("Authorization")
				switch token {
				case "":
					writer(w, r, errutil.Unauthorized("Token missing"))
					return
				case "identity":
					writer(w, r, errutil.Forbidden("").WithName("Forbidden access to "+r.URL.Path))
					return
				}
				a := &auth.Identity{Actor: auth.ActorTypeUser, ActorID: id, AuthMode: auth.AuthModeJWT}
				if token == "missing-user" {
					a.ActorID = uuid.Nil
				}
				next.ServeHTTP(w, r.WithContext(auth.WithIdentity(r.Context(), a)))
			})
		}
	}}, nil)
	base.Route(root, handler.New(svc).Register)
	return func(method, path, token, body string) *httptest.ResponseRecorder {
		r := httptest.NewRequestWithContext(t.Context(), method, root+path, strings.NewReader(body))
		r.Header.Set("Authorization", token)
		if method == http.MethodPost {
			r.Header.Set("Content-Type", "application/json")
		}
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, r)
		return w
	}
}

func TestRecentAndSeen_UserScopedAndValidated(t *testing.T) {
	req := newServer(t)
	require.Equal(t, 401, req(http.MethodGet, "/recent", "", "").Code)
	require.Equal(t, 403, req(http.MethodPost, "/seen", "identity", `{"announcementId":"abc"}`).Code)
	require.Equal(t, 401, req(http.MethodHead, "/recent", "", "").Code)

	first := req(http.MethodGet, "/recent", "user", "")
	require.Equal(t, 200, first.Code)
	require.JSONEq(t, `{"announcements":[{"id":"feature","title":"New feature","body":"Details","imageUrl":"/api/v1/announcement/assets/sample.PNG","link":null,"linkLabel":null,"published":"2026-01-01"}],"lastSeenAnnouncementId":null}`, first.Body.String())
	for _, tt := range []struct{ body, message string }{
		{`{}`, "Required"},
		{`{"announcementId":null}`, "Expected string, received null"},
		{`{"announcementId":""}`, "String must contain at least 1 character(s)"},
		{`{"announcementId":123}`, "Expected string, received number"},
		{`{"announcementId":"` + strings.Repeat("😀", 128) + `"}`, "String must contain at most 255 character(s)"},
	} {
		response := req(http.MethodPost, "/seen", "user", tt.body)
		require.Equal(t, 422, response.Code, response.Body.String())
		require.Contains(t, response.Body.String(), `"error":"ValidationFailure"`)
		require.Contains(t, response.Body.String(), `"announcementId"`)
		require.Contains(t, response.Body.String(), tt.message)
	}
	missing := req(http.MethodPost, "/seen", "missing-user", `{"announcementId":"unknown"}`)
	require.Equal(t, 404, missing.Code)
	require.Contains(t, missing.Body.String(), `"message":"User not found"`)
	require.JSONEq(t, first.Body.String(), req(http.MethodGet, "/recent", "user", "").Body.String())
	updated := req(http.MethodPost, "/seen", "user", `{"announcementId":" unseen "}`)
	require.Equal(t, 200, updated.Code)
	require.JSONEq(t, `{"lastSeenAnnouncementId":" unseen "}`, updated.Body.String())
	require.Contains(t, req(http.MethodGet, "/recent", "user", "").Body.String(), `"lastSeenAnnouncementId":" unseen "`)
}

func TestAsset_PublicStreamingAndNotFound(t *testing.T) {
	req := newServer(t)
	for _, tt := range []struct{ file, mime, body string }{
		{"sample.PNG", "image/png", "image-bytes"},
		{"sample%2EPNG", "image/png", "image-bytes"},
		{"other.unknown", "application/octet-stream", "other-bytes"},
	} {
		response := req(http.MethodGet, "/assets/"+tt.file, "", "")
		require.Equal(t, 200, response.Code)
		require.Equal(t, tt.body, response.Body.String())
		require.Equal(t, tt.mime, response.Header().Get("Content-Type"))
		require.Equal(t, "public, max-age=31536000, immutable", response.Header().Get("Cache-Control"))
		require.Equal(t, "nosniff", response.Header().Get("X-Content-Type-Options"))
	}
	header := req(http.MethodHead, "/assets/sample.PNG", "", "")
	require.Equal(t, 200, header.Code)
	require.Equal(t, "image/png", header.Header().Get("Content-Type"))
	require.Empty(t, header.Body.String())
	for _, name := range []string{"missing.gif", "not.valid.png", "sample%252EPNG", "..%2Fannouncements.json"} {
		response := req(http.MethodGet, "/assets/"+name, "", "")
		require.Equal(t, 404, response.Code)
		require.Contains(t, response.Body.String(), `"message":"Asset not found"`)
		require.Empty(t, response.Header().Get("Cache-Control"))
	}
}
