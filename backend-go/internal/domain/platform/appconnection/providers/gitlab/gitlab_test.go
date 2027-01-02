package gitlab

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/domain/platform/appconnection/registry"
	"github.com/infisical/api/internal/platform/egress"
)

func TestOAuthExchangeAndRefresh(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/oauth/token":
			assert.Equal(t, http.MethodPost, r.Method)
			assert.NoError(t, r.ParseForm())
			assert.Equal(t, "app", r.Form.Get("client_id"))
			assert.Equal(t, "fixture-secret", r.Form.Get("client_secret"))
			assert.Equal(t, "https://infisical.example/organization/app-connections/gitlab/oauth/callback", r.Form.Get("redirect_uri"))
			switch r.Form.Get("grant_type") {
			case "authorization_code":
				assert.Equal(t, "auth-code", r.Form.Get("code"))
				_, _ = fmt.Fprint(w, `{"access_token":"first","refresh_token":"refresh","token_type":"Bearer","expires_in":3600,"created_at":1700000000}`)
			case "refresh_token":
				assert.Equal(t, "refresh", r.Form.Get("refresh_token"))
				_, _ = fmt.Fprint(w, `{"access_token":"updated","refresh_token":"next","token_type":"Bearer","expires_in":3600,"created_at":1700000000}`)
			default:
				w.WriteHeader(http.StatusBadRequest)
			}
		case "/api/v4/user":
			assert.Equal(t, "Bearer first", r.Header.Get("Authorization"))
			_, _ = fmt.Fprint(w, `{"id":1}`)
		default:
			t.Errorf("unexpected upstream path %q", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(srv.Close)
	deps := &registry.Deps{
		HTTPClient: (egress.Policy{AllowInternal: true}).HTTPClient(time.Second),
		SiteURL:    "https://infisical.example",
		Env: func(context.Context) (registry.Env, error) {
			return registry.Env{clientIDEnv: "app", clientSecretEnv: "fixture-secret"}, nil
		},
	}
	in := &registry.ValidateInput{Method: oauth, Credentials: models.Credentials{"code": "auth-code", "instanceUrl": srv.URL}}
	creds, err := validate(t.Context(), deps, in)
	require.NoError(t, err)
	require.NotContains(t, creds, "code")
	require.Equal(t, "first", creds["accessToken"])
	id := uuid.New()
	conn := &models.Revealed{Record: models.Record{ID: id, Method: oauth}, Credentials: creds, CredentialsHash: "previous-hash"}
	conn.Credentials["expiresAt"] = time.Now().Add(-time.Hour).Format(time.RFC3339)
	var saved models.Credentials
	c, err := authenticatedClient(t.Context(), &registry.RouteDeps{
		Deps: deps, SaveRefreshedCredentials: func(_ context.Context, gotID uuid.UUID, credentials models.Credentials, hash string) error {
			assert.Equal(t, id, gotID)
			assert.Equal(t, "previous-hash", hash)
			saved = credentials
			return nil
		},
	}, conn)
	require.NoError(t, err)
	require.Equal(t, "next", saved["refreshToken"])
	require.Equal(t, "Bearer updated", c.headers.Get("Authorization"))
}
