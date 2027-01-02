package handler_test

import (
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/kms/oidcissuer/handler"
	"github.com/infisical/api/internal/domain/kms/oidcissuer/service"
	oidcissuertest "github.com/infisical/api/internal/domain/kms/oidcissuer/testing"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/keystore"
)

func newServer(t *testing.T) (*chi.Mux, *service.Service) {
	t.Helper()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	svc := service.New(t.Context(), logger, &service.Deps{
		Keys: oidcissuertest.NewFakeKeys(time.Now), Cache: keystore.NewMemoryKeyStore(),
		Locks: &oidcissuertest.FakeLocks{}, Audit: &oidcissuertest.FakeAudit{}, SiteURL: "https://app.example.com",
	})
	mux := chi.NewRouter()
	r := route.NewRouter(mux, &route.Hooks{WriteError: httpx.NewErrorWriter(logger).Write}, nil)
	r.Route("/api/v1/oidc-issuer", handler.New(svc).Register)
	return mux, svc
}

func get(mux *chi.Mux, path string) *httptest.ResponseRecorder {
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/oidc-issuer"+path, nil))
	return rec
}

func TestDiscoveryDocument_IsPublicAndCacheable(t *testing.T) {
	mux, _ := newServer(t)
	org := uuid.NewString()

	rec := get(mux, "/organizations/"+org+"/.well-known/openid-configuration")
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	assert.Equal(t, "public, max-age=3600, must-revalidate", rec.Header().Get("Cache-Control"))
	issuer := "https://app.example.com/api/v1/oidc-issuer/organizations/" + org
	assert.JSONEq(t, `{
		"issuer": "`+issuer+`",
		"jwks_uri": "`+issuer+`/.well-known/jwks.json",
		"response_types_supported": ["id_token"],
		"subject_types_supported": ["public"],
		"id_token_signing_alg_values_supported": ["RS256"],
		"scopes_supported": ["openid"],
		"claims_supported": ["iss", "sub", "aud", "exp", "iat", "nbf", "jti", "project_id"]
	}`, rec.Body.String())

	rec = get(mux, "/organizations/not-a-uuid/.well-known/openid-configuration")
	assert.Equal(t, http.StatusUnprocessableEntity, rec.Code)
}

func TestJWKS_EmptySetIsNotCacheable(t *testing.T) {
	mux, svc := newServer(t)
	org := uuid.New()

	rec := get(mux, "/organizations/"+org.String()+"/.well-known/jwks.json")
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	assert.Equal(t, "no-store", rec.Header().Get("Cache-Control"))
	assert.JSONEq(t, `{"keys":[]}`, rec.Body.String())

	_, err := svc.SignToken(t.Context(), service.SignTokenInput{
		Connection: service.Connection{ID: "c", Name: "n", OrgID: org}, Audience: "aud",
	})
	require.NoError(t, err)
	rec = get(mux, "/organizations/"+org.String()+"/.well-known/jwks.json")
	require.Equal(t, http.StatusOK, rec.Code)
	assert.Equal(t, "public, max-age=3600, must-revalidate", rec.Header().Get("Cache-Control"))
	assert.Contains(t, rec.Body.String(), `"kty":"RSA"`)

	rec = get(mux, "/organizations/nope/.well-known/jwks.json")
	assert.Equal(t, http.StatusUnprocessableEntity, rec.Code)
}
