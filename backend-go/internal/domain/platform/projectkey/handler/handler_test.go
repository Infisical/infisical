package handler_test

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/projectkey/handler"
	"github.com/infisical/api/internal/domain/platform/projectkey/service"
	projectkeytest "github.com/infisical/api/internal/domain/platform/projectkey/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type access struct{}

func (access) AssertProjectAccess(context.Context, *auth.Identity, string) error { return nil }
func (access) AssertMemberEdit(context.Context, *auth.Identity, string) error    { return nil }
func (access) HasDirectUser(context.Context, string, string) (bool, error)       { return true, nil }

func TestUploadProjectKeyRoute(t *testing.T) {
	db := projectkeytest.NewFakeStore()
	sender, receiver := uuid.New(), uuid.New()
	svc := service.New(t.Context(), slog.Default(), &service.Deps{Store: db, Permission: access{}, Memberships: access{}})
	mux := chi.NewRouter()
	writer := httpx.NewErrorWriter(slog.Default())
	spec := route.NewSpec()
	router := route.NewRouter(mux, &route.Hooks{
		Auth: func(spec route.AuthSpec) func(http.Handler) http.Handler {
			require.Equal(t, []auth.AuthMode{auth.AuthModeJWT}, spec.Modes)
			require.False(t, spec.AllowNoOrg)
			return func(next http.Handler) http.Handler {
				return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					if r.Header.Get("Authorization") == "" {
						writer.Write(w, r, errutil.Unauthorized("Missing authorization"))
						return
					}
					next.ServeHTTP(w, r.WithContext(auth.WithIdentity(r.Context(), &auth.Identity{ActorID: sender})))
				})
			}
		},
		RateLimit: func(bucket route.RateLimit) func(http.Handler) http.Handler {
			require.Equal(t, route.WriteLimit, bucket)
			return func(next http.Handler) http.Handler { return next }
		},
		WriteError: writer.Write,
	}, spec)
	router.Route("/api/v1/workspace", handler.New(svc).Register)
	rawSpec, err := json.Marshal(spec.Document())
	require.NoError(t, err)
	require.Contains(t, string(rawSpec), `"operationId":"uploadProjectKey"`)

	request := func(body string, authenticated bool, status int) string {
		t.Helper()
		req := httptest.NewRequest(http.MethodPost, "/api/v1/workspace/%20project%20/key", strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		if authenticated {
			req.Header.Set("Authorization", "Bearer fixture")
		}
		out := httptest.NewRecorder()
		mux.ServeHTTP(out, req)
		require.Equal(t, status, out.Code, out.Body.String())
		return out.Body.String()
	}
	request("{}", false, http.StatusUnauthorized)
	invalid := request(`{"key":{"userId":null,"nonce":3}}`, true, http.StatusUnprocessableEntity)
	require.Contains(t, invalid, `"path":["key","encryptedKey"]`)
	require.Contains(t, invalid, `"path":["key","nonce"]`)
	require.Contains(t, invalid, `"path":["key","userId"]`)
	require.JSONEq(t, `{"reqId":"","statusCode":422,"error":"ValidationFailure","message":[
		{"code":"invalid_type","expected":"string","received":"undefined","path":["key","encryptedKey"],"message":"Required"},
		{"code":"invalid_type","expected":"string","received":"number","path":["key","nonce"],"message":"Expected string, received number"},
		{"code":"invalid_type","expected":"string","received":"null","path":["key","userId"],"message":"Expected string, received null"}
	]}`, invalid)
	absent, err := db.FindLatest(t.Context(), "project", receiver)
	require.NoError(t, err)
	require.Nil(t, absent)

	out := request(`{"key":{"userId":" `+receiver.String()+` ","encryptedKey":" key ","nonce":"  "}}`, true, http.StatusOK)
	require.JSONEq(t, `{"message":"Successfully uploaded key to workspace"}`, out)
	got, err := db.FindLatest(t.Context(), "project", receiver)
	require.NoError(t, err)
	require.NotNil(t, got)
	require.Equal(t, "key", got.Record().EncryptedKey)
	require.Empty(t, got.Record().Nonce)
}
