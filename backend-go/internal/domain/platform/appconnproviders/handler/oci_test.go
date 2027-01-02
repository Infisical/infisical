package handler

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/domain/platform/appconnproviders/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type ociRouteConnector struct {
	calls int
}

func (c *ociRouteConnector) Connect(context.Context, *auth.Identity, []models.App, uuid.UUID) (*models.Revealed, error) {
	c.calls++
	return &models.Revealed{Credentials: json.RawMessage(`{}`)}, nil
}

func (*ociRouteConnector) SaveRefreshedCredentials(context.Context, uuid.UUID, any, string) error {
	return errutil.InternalServer("unexpected write")
}

type ociRoutePlan struct{}

func (ociRoutePlan) HasEnterpriseAppConnections(context.Context, uuid.UUID) (bool, error) {
	return true, nil
}

func TestOCIValidationAndEmptyResponses(t *testing.T) {
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	connector := &ociRouteConnector{}
	handler := New(service.NewLookups(t.Context(), log, &service.LookupsDeps{Connector: connector, Plan: ociRoutePlan{}}))
	mux := chi.NewRouter()
	router := route.NewRouter(mux, &route.Hooks{
		Auth: func(spec route.AuthSpec) func(http.Handler) http.Handler {
			require.Equal(t, []auth.AuthMode{auth.AuthModeJWT, auth.AuthModeOAuth}, spec.Modes)
			return func(next http.Handler) http.Handler {
				return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					next.ServeHTTP(w, r.WithContext(auth.WithIdentity(r.Context(), &auth.Identity{})))
				})
			}
		},
		RateLimit: func(limit route.RateLimit) func(http.Handler) http.Handler {
			require.Equal(t, route.ReadLimit, limit)
			return func(next http.Handler) http.Handler { return next }
		},
		WriteError: httpx.NewErrorWriter(log).Write,
	}, nil)
	const prefix = "/api/v1/app-connections/oci"
	router.Route(prefix, handler.registerOCI)
	id := uuid.NewString()

	read := func(path string) *httptest.ResponseRecorder {
		result := httptest.NewRecorder()
		mux.ServeHTTP(result, httptest.NewRequestWithContext(t.Context(), http.MethodGet, prefix+path, nil))
		return result
	}
	refused := read("/" + id + "/vault-keys?compartmentOcid=&vaultOcid=")
	require.Equal(t, http.StatusUnprocessableEntity, refused.Code)
	require.JSONEq(t, `{"reqId":"","statusCode":422,"error":"ValidationFailure","message":[{"code":"too_small","message":"Compartment OCID required","path":["compartmentOcid"]},{"code":"too_small","message":"Vault OCID required","path":["vaultOcid"]}]}`, refused.Body.String())
	require.Equal(t, 0, connector.calls)

	for _, path := range []string{"/compartments", "/vaults?compartmentOcid=compartment", "/vault-keys?compartmentOcid=compartment&vaultOcid=vault"} {
		result := read("/" + id + path)
		require.Equal(t, http.StatusOK, result.Code)
		require.JSONEq(t, `[]`, result.Body.String())
	}
	require.Equal(t, 3, connector.calls)
}
