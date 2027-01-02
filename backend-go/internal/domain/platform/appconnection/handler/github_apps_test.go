package handler

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/appconnection/registry"
	"github.com/infisical/api/internal/domain/platform/appconnection/service"
	"github.com/infisical/api/internal/domain/platform/appconnection/store"
	appconnectiontest "github.com/infisical/api/internal/domain/platform/appconnection/testing"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type manifestActor struct{ identity *auth.Identity }

func (m manifestActor) ManifestActor(_ context.Context, userID, orgID uuid.UUID, _ auth.ActorAuthMethod) (*auth.Identity, error) {
	if m.identity.ActorID == userID && m.identity.OrgID == orgID {
		copyOfActor := *m.identity
		return &copyOfActor, nil
	}
	return nil, nil //nolint:nilnil // missing user
}

func TestGitHubAppsRoutes(t *testing.T) {
	f := &routeFixture{
		store: appconnectiontest.NewFakeStore(), rules: &accessRules{},
		actor: &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: uuid.New()},
	}
	logger := slog.New(slog.DiscardHandler)
	writer := httpx.NewErrorWriter(logger)
	apps := appconnectiontest.NewFakeGitHubAppStore()
	stores := service.GitHubAppStores{Apps: apps, Counts: f.store}
	env := func(context.Context, string) (map[string]string, error) { return nil, nil }
	creds := service.NewGitHubAppCredentialsService(apps, plaintextCipher{}, env)
	exchanges := 0
	client := registry.NewGitHubAppClient(&http.Client{Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
		require.Equal(t, http.MethodPost, req.Method)
		require.Equal(t, "api.github.com", req.URL.Host)
		exchanges++
		if req.URL.Path == "/app-manifests/expired/conversions" {
			return upstreamResponse(http.StatusNotFound, "{}")
		}
		require.Equal(t, "/app-manifests/converted/conversions", req.URL.Path)
		return upstreamResponse(http.StatusCreated, `{"id":81,"slug":"custom","client_id":"client-id","client_secret":"mock-secret","pem":"mock-key","owner":{"login":"test-owner"}}`)
	})}, false)
	svc := service.NewGitHubAppsService(logger, &service.GitHubAppsDeps{
		Permission: f.rules, Cipher: plaintextCipher{}, Stores: stores, Tx: pgtx.NewInMemoryRunner(stores, apps.Snapshot), Credentials: creds,
		Signer: registry.NewGitHubManifestSigner(t.Name()), Actors: manifestActor{identity: f.actor},
		Claims: store.NewGitHubManifestClaimCache(keystore.NewMemoryKeyStore()), Client: client, SiteURL: "https://infisical.example",
	})
	mux := chi.NewRouter()
	r := route.NewRouter(mux, &route.Hooks{
		Auth: func(spec route.AuthSpec) func(http.Handler) http.Handler {
			return func(next http.Handler) http.Handler {
				return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
					if !slices.Contains(spec.Modes, auth.AuthMode(req.Header.Get("Test-Auth-Mode"))) {
						writer.Write(w, req, errutil.Unauthorized("Authentication required"))
						return
					}
					next.ServeHTTP(w, req.WithContext(auth.WithIdentity(req.Context(), f.actor)))
				})
			}
		},
		RateLimit: func(limit route.RateLimit) func(http.Handler) http.Handler {
			return func(next http.Handler) http.Handler {
				return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
					f.bucket = limit
					next.ServeHTTP(w, req)
				})
			}
		},
		WriteError: writer.Write,
	}, nil)
	NewGitHubAppsHandler(svc, f).Register(r)
	request := func(method, path, body string, mode auth.AuthMode, status int) *httptest.ResponseRecorder {
		t.Helper()
		req := httptest.NewRequestWithContext(t.Context(), method, "/api/v1/github-apps"+path, strings.NewReader(body))
		req.Header.Set("Test-Auth-Mode", string(mode))
		if body != "" {
			req.Header.Set("Content-Type", "application/json")
		}
		res := httptest.NewRecorder()
		mux.ServeHTTP(res, req)
		require.Equal(t, status, res.Code, res.Body.String())
		return res
	}
	request(http.MethodGet, "", "", "", http.StatusUnauthorized)
	request(http.MethodGet, "/", "", "", http.StatusUnauthorized)
	res := request(http.MethodGet, "", "", auth.AuthModeIdentityAccessToken, http.StatusOK)
	require.JSONEq(t, `{"gitHubApps":[]}`, res.Body.String())
	require.Equal(t, route.ReadLimit, f.bucket)

	body := `{"name":" custom ","installState":"install-state","githubOrg":"test org"}`
	request(http.MethodPost, "/manifest/initiate", body, auth.AuthModeIdentityAccessToken, http.StatusUnauthorized)
	request(http.MethodPost, "/manifest/initiate", `{"name":" "}`, auth.AuthModeJWT, http.StatusUnprocessableEntity)
	res = request(http.MethodGet, "/manifest/callback?code=%20", "", "", http.StatusUnprocessableEntity)
	require.Contains(t, res.Body.String(), `"minimum":1`)
	require.Contains(t, res.Body.String(), `"received":"undefined"`)
	require.Zero(t, exchanges)
	request(http.MethodGet, "/manifest/callback?code=converted&state=bad", "", "", http.StatusBadRequest)
	res = request(http.MethodPost, "/manifest/initiate", body, auth.AuthModeOAuth, http.StatusOK)
	require.Equal(t, route.WriteLimit, f.bucket)
	require.Empty(t, f.logs)
	var initiated manifestInitiateRes
	require.NoError(t, json.Unmarshal(res.Body.Bytes(), &initiated))
	require.Equal(t, "https://github.com/organizations/test%20org/settings/apps/new", initiated.ActionURL)
	require.Equal(t, "custom", initiated.Manifest["name"])
	callbackPath := "/manifest/callback?state=" + url.QueryEscape(initiated.State)
	f.rules.denied = service.ActionCreate
	request(http.MethodGet, callbackPath+"&code=converted", "", "", http.StatusForbidden)
	require.Zero(t, exchanges)
	f.rules.denied = ""
	request(http.MethodGet, callbackPath+"&code=expired", "", "", http.StatusBadRequest)
	require.Equal(t, 1, exchanges)
	res = request(http.MethodGet, callbackPath+"&code=converted", "", "", http.StatusFound)
	require.Equal(t, route.WriteLimit, f.bucket)
	redirect, err := url.Parse(res.Header().Get("Location"))
	require.NoError(t, err)
	id := redirect.Query().Get("gitHubAppId")
	require.NotEmpty(t, id)
	require.Equal(t, "install-state", redirect.Query().Get("installState"))
	require.Len(t, f.logs, 1)
	require.Equal(t, auditlog.EventTypeCreateGithubApp, f.logs[0].Event.Type)
	request(http.MethodGet, callbackPath+"&code=converted", "", "", http.StatusBadRequest)
	require.Equal(t, 2, exchanges)
	res = request(http.MethodGet, "", "", auth.AuthModeJWT, http.StatusOK)
	require.Contains(t, res.Body.String(), `"clientId":"client-id"`)
	require.NotContains(t, res.Body.String(), "mock-secret")
	require.NotContains(t, res.Body.String(), "mock-key")

	request(http.MethodDelete, "/"+uuid.NewString(), "", auth.AuthModeJWT, http.StatusNotFound)
	f.rules.denied = service.ActionDelete
	request(http.MethodDelete, "/"+id, "", auth.AuthModeJWT, http.StatusForbidden)
	f.rules.denied = ""
	res = request(http.MethodDelete, "/"+id, "", auth.AuthModeJWT, http.StatusOK)
	require.NotContains(t, res.Body.String(), "mock-secret")
	require.Equal(t, route.WriteLimit, f.bucket)
	require.Len(t, f.logs, 2)
	require.Equal(t, auditlog.EventTypeDeleteGithubApp, f.logs[1].Event.Type)
	res = request(http.MethodGet, "", "", auth.AuthModeJWT, http.StatusOK)
	require.JSONEq(t, `{"gitHubApps":[]}`, res.Body.String())
	require.Equal(t, 2, exchanges)
}
