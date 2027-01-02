package handler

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

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/domain/platform/appconnproviders/service"
	"github.com/infisical/api/internal/domain/platform/appconnproviders/store"
	connstest "github.com/infisical/api/internal/domain/platform/appconnproviders/testing"
	license "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type crudFixture struct{}

func (f crudFixture) ScopeAbility(context.Context, *auth.Identity, string) (service.ConnectionAbility, error) {
	return f, nil
}
func (crudFixture) Assert(string, string, map[string]any) error { return nil }
func (crudFixture) Can(string, string, map[string]any) bool     { return true }
func (crudFixture) Encrypt(_ context.Context, _ uuid.UUID, _ *string, b []byte) ([]byte, error) {
	return b, nil
}
func (crudFixture) Decrypt(_ context.Context, _ uuid.UUID, _ *string, b []byte) ([]byte, error) {
	return b, nil
}
func (crudFixture) GetResourceLimits(context.Context, string) license.ResourceLimits {
	return license.NoResourceLimits()
}
func (crudFixture) ValidateCredentials(_ context.Context, _ models.App, _ string, v map[string]json.RawMessage) ([]byte, error) {
	if len(v) == 0 {
		return nil, errutil.Invalid("API Key required", "credentials", "apiKey")
	}
	return json.Marshal(v)
}

func TestProviderCRUDLifecycle(t *testing.T) {
	const base = "/openai"
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	mem := connstest.NewFakeStore()
	f := crudFixture{}
	s := service.NewCRUD(&service.CRUDDeps{Store: mem, Permission: f, Cipher: f, Limits: f, Validator: f,
		Tx: pgtx.NewInMemoryRunner[store.Store](mem, func() func() { return func() {} }),
	})
	h := &Handler{crud: s}
	mux := chi.NewRouter()
	actor := &auth.Identity{OrgID: uuid.New()}
	r := route.NewRouter(mux, &route.Hooks{
		Auth: func(spec route.AuthSpec) func(http.Handler) http.Handler {
			require.Equal(t, machineAuth().Modes, spec.Modes)
			return func(next http.Handler) http.Handler {
				return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					next.ServeHTTP(w, r.WithContext(auth.WithIdentity(r.Context(), actor)))
				})
			}
		},
		WriteError: httpx.NewErrorWriter(log).Write,
	}, nil)
	r.Route(base, func(sub *route.Router) { h.registerProvider(sub, service.Provider{App: models.AppOpenAI}) })
	makeReq := func(method, path, body string, status int) *httptest.ResponseRecorder {
		req := httptest.NewRequestWithContext(t.Context(), method, base+path, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		res := httptest.NewRecorder()
		mux.ServeHTTP(res, req)
		require.Equal(t, status, res.Code, "%s %s: %s", method, path, res.Body.String())
		return res
	}
	require.JSONEq(t, `{"appConnections":[]}`, makeReq("GET", "", "", 200).Body.String())
	makeReq("POST", "", `{"name":"new","method":"api-key","credentials":{}}`, 422)
	require.JSONEq(t, `{"appConnections":[]}`, makeReq("GET", "/available", "", 200).Body.String())
	body, err := json.Marshal(map[string]any{"name": "new", "method": "api-key", "credentials": map[string]string{"apiKey": uuid.NewString()}})
	require.NoError(t, err)
	created := makeReq("POST", "", string(body), 200)
	var result connectionRes
	require.NoError(t, json.Unmarshal(created.Body.Bytes(), &result))
	require.Empty(t, result.Connection.Credentials)
	id := "/" + result.Connection.ID.String()
	makeReq("GET", "/connection-name/new", "", 200)
	makeReq("PATCH", id, `{"name":"updated"}`, 200)
	makeReq("GET", "/connection-name/new", "", 404)
	makeReq("GET", "/connection-name/updated", "", 200)
	makeReq("DELETE", id, "", 200)
	makeReq("GET", id, "", 404)
}
