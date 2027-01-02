package handler

import (
	"context"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/domain/platform/appconnection/registry"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/egress"
	"github.com/infisical/api/internal/platform/httpx/route"
)

const azureID = "2d2a945c-15a1-416f-89de-390175421c71"

func TestAzureProviderRoutes(t *testing.T) {
	for _, tc := range []struct {
		provider, method, scope, path, result, empty string
		status                                       int
	}{
		{"azure-key-vault", "client-secret", "https://vault.azure.net/.default", "", "", "", 0},
		{"azure-app-configuration", "oauth", "openid offline_access https://azconfig.io/.default", "", "", "", 0},
		{"azure-client-secrets", "client-secret", "https://graph.microsoft.com/.default", "clients", `{"clients":[{"name":"Application","id":"obj","appId":"client"}]}`, `{"clients":[]}`, 500},
		{"azure-devops", "access-token", "", "projects", `{"projects":[{"name":"Project","id":"project","appId":"project"}]}`, `{"projects":[]}`, 500},
		{"azure-dns", "client-secret", "https://management.azure.com/.default", "azure-dns-zones", `[{"name":"example.test","id":"zone"}]`, `[]`, 400},
		{"azure-entra-id", "client-secret", "https://graph.microsoft.com/.default", "scim-service-principals?search=Exam%27ple", `{"servicePrincipals":[{"displayName":"Example","id":"scim","appId":"client"}]}`, `{"servicePrincipals":[]}`, 400},
	} {
		t.Run(tc.provider, func(t *testing.T) {
			var scenario atomic.Int32
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				write := func(value string) { _, _ = fmt.Fprint(w, value) }
				if strings.HasSuffix(r.URL.Path, "/oauth2/v2.0/token") {
					assert.Equal(t, http.MethodPost, r.Method)
					assert.NoError(t, r.ParseForm())
					assert.Equal(t, tc.scope, r.Form.Get("scope"))
					if tc.method == "oauth" {
						assert.Equal(t, "authorization_code", r.Form.Get("grant_type"))
						assert.Equal(t, "code", r.Form.Get("code"))
						assert.Equal(t, "https://infisical.example/organization/app-connections/azure/oauth/callback", r.Form.Get("redirect_uri"))
					} else {
						assert.Equal(t, "client_credentials", r.Form.Get("grant_type"))
					}
					if scenario.Load() == 3 {
						w.WriteHeader(http.StatusUnauthorized)
						write(`{"error":"invalid_client","error_description":"Cloud rejected credentials"}`)
						return
					}
					write(`{"access_token":"azure-token","refresh_token":"refresh","expires_in":3600}`)
					return
				}
				if tc.method == "access-token" {
					user, pass, ok := r.BasicAuth()
					assert.True(t, ok)
					assert.Equal(t, "test-token", pass)
					if r.URL.Query().Get("$top") != "" {
						assert.Empty(t, user)
					} else {
						assert.Equal(t, "user", user)
					}
				} else {
					assert.Equal(t, "Bearer azure-token", r.Header.Get("Authorization"))
				}
				switch scenario.Load() {
				case 1:
					write(`{"value":[]}`)
					return
				case 2, 3:
					w.WriteHeader(http.StatusForbidden)
					write(`{"error":{"message":"Cloud denied access"}}`)
					return
				}
				switch {
				case r.URL.Path == "/v1.0/applications":
					write(`{"value":[{"displayName":"Application","id":"obj","appId":"client"}]}`)
				case r.URL.Path == "/example/_apis/projects":
					write(`{"value":[{"name":"Project","id":"project","description":"not returned"}]}`)
				case strings.HasSuffix(r.URL.Path, "/Microsoft.Network/dnszones"):
					write(`{"value":[{"name":"example.test","id":"zone"}]}`)
				case r.URL.Path == "/v1.0/servicePrincipals":
					assert.Equal(t, "startswith(displayName,'Example')", r.URL.Query().Get("$filter"))
					write(`{"value":[{"displayName":"Example","id":"scim","appId":"client"}]}`)
				case r.URL.Path == "/v1.0/servicePrincipals/scim/synchronization/jobs":
					write(`{"value":[{"id":"job"}]}`)
				default:
					t.Errorf("unexpected endpoint: %s", r.URL.Path)
					w.WriteHeader(http.StatusNotFound)
				}
			}))
			t.Cleanup(upstream.Close)
			target, err := url.Parse(upstream.URL)
			require.NoError(t, err)
			httpClient := (egress.Policy{AllowInternal: true}).HTTPClient(0)
			f := newRouteFixture(t, func(req *http.Request) (*http.Response, error) {
				local := req.Clone(req.Context())
				local.URL.Host, local.URL.Scheme = target.Host, target.Scheme
				return httpClient.Do(local)
			}, func(d *registry.Deps) {
				d.SiteURL = "https://infisical.example"
				d.Env = func(context.Context) (registry.Env, error) {
					return registry.Env{
						"INF_APP_CONNECTION_AZURE_APP_CONFIGURATION_CLIENT_ID":     "configured-id",
						"INF_APP_CONNECTION_AZURE_APP_CONFIGURATION_CLIENT_SECRET": "configured-secret",
					}, nil
				}
			})
			create := func(credentials string, status int) string {
				return f.request(t, http.MethodPost, "/"+tc.provider, fmt.Sprintf(`{"name":"azure","method":%q,"credentials":%s}`, tc.method, credentials), auth.AuthModeJWT, status)
			}
			create(`{}`, http.StatusUnprocessableEntity)
			credentials := fmt.Sprintf(`{"clientId":%q,"tenantId":%q,"subscriptionId":%q,"clientSecret":"test-secret"}`, azureID, azureID, azureID)
			switch tc.method {
			case "oauth":
				credentials = `{"code":"code"}`
			case "access-token":
				credentials = `{"accessToken":"test-token","orgName":"example"}`
			}
			scenario.Store(3)
			create(credentials, http.StatusBadRequest)
			require.Zero(t, f.store.Len())
			scenario.Store(0)
			created := create(credentials, http.StatusOK)
			require.NotContains(t, created, "test-secret")
			require.NotContains(t, created, "azure-token")
			require.NotContains(t, created, "test-token")
			if tc.path == "" {
				return
			}
			path := "/" + tc.provider + "/" + createdConnectionID(t, created) + "/" + tc.path
			f.request(t, http.MethodGet, path, "", auth.AuthModeIdentityAccessToken, http.StatusUnauthorized)
			require.JSONEq(t, tc.result, f.request(t, http.MethodGet, path, "", auth.AuthModeOAuth, http.StatusOK))
			require.Equal(t, route.ReadLimit, f.bucket)
			scenario.Store(1)
			require.JSONEq(t, tc.empty, f.request(t, http.MethodGet, path, "", auth.AuthModeJWT, http.StatusOK))
			scenario.Store(2)
			f.request(t, http.MethodGet, path, "", auth.AuthModeJWT, tc.status)
		})
	}
}

func TestADCSProviderRoutes(t *testing.T) {
	var scenario atomic.Int32
	upstream := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/certsrv/certrqus.asp":
			if scenario.Load() == 2 {
				if authorization := r.Header.Get("Authorization"); authorization != "" {
					assert.True(t, strings.HasPrefix(authorization, "NTLM "))
				}
				w.Header().Set("WWW-Authenticate", "NTLM")
				w.WriteHeader(http.StatusUnauthorized)
				_, _ = fmt.Fprint(w, "Authentication required")
				return
			}
			assert.Empty(t, r.Header.Get("Authorization"))
			_, _ = fmt.Fprint(w, "Microsoft Active Directory Certificate Services")
		case "/certsrv/certrqxt.asp":
			switch scenario.Load() {
			case 0:
				_, _ = fmt.Fprint(w, `<option value="1;WebServer"><option value="2;WebServer"><option value="3;User">`)
			case 1:
				_, _ = fmt.Fprint(w, `<option value="invalid">`)
			default:
				w.WriteHeader(http.StatusForbidden)
			}
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(upstream.Close)
	f := newRouteFixture(t, nil, func(d *registry.Deps) { d.Egress = egress.Policy{AllowInternal: true} })
	certificate := string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: upstream.Certificate().Raw}))
	password := uuid.NewString()
	body := fmt.Sprintf(`{"name":"enrollment","method":"username-password","credentials":{"adcsUrl":%q,"username":"DOMAIN\\user","password":%q,"sslCertificate":%q}}`, upstream.URL, password, certificate)
	f.request(t, http.MethodPost, "/azure-adcs", strings.Replace(body, "https://", "http://", 1), auth.AuthModeJWT, http.StatusUnprocessableEntity)
	scenario.Store(2)
	f.request(t, http.MethodPost, "/azure-adcs", body, auth.AuthModeJWT, http.StatusBadRequest)
	require.Zero(t, f.store.Len())
	scenario.Store(0)
	created := f.request(t, http.MethodPost, "/azure-adcs", body, auth.AuthModeJWT, http.StatusOK)
	require.NotContains(t, created, `"password"`)
	path := "/azure-adcs/" + createdConnectionID(t, created) + "/adcs-templates"
	require.JSONEq(t, `{"templates":["WebServer","User"]}`, f.request(t, http.MethodGet, path, "", auth.AuthModeIdentityAccessToken, http.StatusOK))
	scenario.Store(1)
	require.JSONEq(t, `{"templates":[]}`, f.request(t, http.MethodGet, path, "", auth.AuthModeOAuth, http.StatusOK))
	scenario.Store(2)
	f.request(t, http.MethodGet, path, "", auth.AuthModeJWT, http.StatusInternalServerError)

	gateway := uuid.New()
	credentials := fmt.Sprintf(`{"host":"ca.example.test","username":"user","password":%q}`, password)
	adcs := fmt.Sprintf(`{"name":"adcs","method":"username-password","gatewayId":%q,"credentials":%s}`, gateway, credentials)
	f.request(t, http.MethodPost, "/adcs", strings.Replace(adcs, "ca.example.test", "", 1), auth.AuthModeJWT, http.StatusUnprocessableEntity)
	f.request(t, http.MethodPost, "/adcs", adcs, auth.AuthModeJWT, http.StatusNotImplemented)
	require.Equal(t, 1, f.store.Len())
	id := uuid.New()
	_, err := f.store.Insert(t.Context(), models.Restore(models.Record{ID: id, OrgID: f.actor.OrgID, Name: "existing-adcs", App: models.ProviderADCS,
		Method: "username-password", GatewayID: &gateway, EncryptedCredentials: []byte(credentials)}))
	require.NoError(t, err)
	path = "/adcs/" + id.String() + "/certificate-templates"
	f.request(t, http.MethodGet, path+"?caName=%20", "", auth.AuthModeJWT, http.StatusUnprocessableEntity)
	f.request(t, http.MethodGet, path, "", auth.AuthModeIdentityAccessToken, http.StatusNotImplemented)
	require.Equal(t, route.ReadLimit, f.bucket)
}

func createdConnectionID(t *testing.T, response string) string {
	t.Helper()
	var body struct{ AppConnection struct{ ID string } }
	require.NoError(t, json.Unmarshal([]byte(response), &body))
	require.NotEmpty(t, body.AppConnection.ID)
	return body.AppConnection.ID
}
