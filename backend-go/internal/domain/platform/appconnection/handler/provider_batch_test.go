package handler

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

func TestRegister_BatchProviderLookups(t *testing.T) {
	for _, tc := range []struct {
		app                                                       models.Provider
		method, credentials, missing, path, host, upstream, token string
		validate, found, empty, want, wantEmpty                   string
	}{
		{
			app: models.ProviderCloudflare, method: "api-token", credentials: `{"accountId":"account-1","apiToken":" token "}`,
			missing: "API token required", path: "cloudflare-pages-projects",
			host: "api.cloudflare.com", upstream: "/client/v4/accounts/account-1/pages/projects", token: "token",
			validate: `{"result":{"id":"account-1"}}`, found: `{"result":[{"id":"page","name":"demo","extra":true}]}`,
			empty: `{"result":[]}`, want: `[{"id":"page","name":"demo"}]`, wantEmpty: `[]`,
		},
		{
			app: models.ProviderDigitalOcean, method: "api-token", credentials: `{"apiToken":" token "}`,
			missing: "API Token required", path: "apps", host: "api.digitalocean.com", upstream: "/v2/apps", token: "token",
			validate: `{"apps":[]}`, found: `{"apps":[{"id":"app","spec":{"name":"demo","region":"nyc"}}]}`,
			empty: `{"apps":[]}`, want: `{"apps":[{"id":"app","spec":{"name":"demo"}}]}`, wantEmpty: `{"apps":[]}`,
		},
		{
			app: models.ProviderFlyio, method: "access-token", credentials: `{"accessToken":" FlyV1 token "}`,
			missing: "Access Token required", path: "apps", host: "api.fly.io", upstream: "/graphql", token: "FlyV1 token",
			validate: `{"data":{"viewer":{"id":null,"email":"fixture@example.test"}}}`,
			found:    `{"data":{"apps":{"nodes":[{"id":"app","name":"demo","hostname":"demo.example.test"}]}}}`,
			empty:    `{"data":{"apps":{"nodes":[]}}}`, want: `[{"id":"app","name":"demo"}]`, wantEmpty: `[]`,
		},
	} {
		t.Run(string(tc.app), func(t *testing.T) {
			var status int
			var payload string
			var validate bool
			var calls int
			f := newRouteFixture(t, func(req *http.Request) (*http.Response, error) {
				calls++
				require.Equal(t, tc.host, req.URL.Host)
				require.Equal(t, "Bearer "+tc.token, req.Header.Get("Authorization"))
				path := tc.upstream
				if tc.app == models.ProviderCloudflare && validate {
					path = strings.TrimSuffix(path, "/pages/projects")
				}
				require.Equal(t, path, req.URL.Path)
				if tc.app == models.ProviderFlyio {
					require.Equal(t, http.MethodPost, req.Method)
					body, err := io.ReadAll(req.Body)
					require.NoError(t, err)
					if validate {
						require.Contains(t, string(body), "viewer")
					} else {
						require.Contains(t, string(body), "GetApps")
					}
				} else {
					require.Equal(t, http.MethodGet, req.Method)
				}
				res, err := upstreamResponse(status, payload)
				res.Header.Set("Content-Type", "application/json")
				return res, err
			})
			root := "/" + string(tc.app)
			body := func(credentials string) string {
				return fmt.Sprintf(`{"name":"batch-provider","method":%q,"credentials":%s}`, tc.method, credentials)
			}
			invalid := strings.ReplaceAll(tc.credentials, " token ", "")
			if tc.app == models.ProviderFlyio {
				invalid = `{"accessToken":""}`
			}
			response := f.request(t, http.MethodPost, root, body(invalid), auth.AuthModeJWT, http.StatusUnprocessableEntity)
			require.Contains(t, response, tc.missing)
			require.Zero(t, calls)
			status, payload, validate = http.StatusUnauthorized, `{"errors":[]}`, true
			response = f.request(t, http.MethodPost, root, body(tc.credentials), auth.AuthModeJWT, http.StatusBadRequest)
			require.Contains(t, response, "Failed to validate credentials: Request failed with status code 401")
			require.Zero(t, f.store.Len())

			status, payload = http.StatusOK, tc.validate
			response = f.request(t, http.MethodPost, root, body(tc.credentials), auth.AuthModeJWT, http.StatusOK)
			require.Equal(t, 1, f.store.Len())
			var created struct {
				AppConnection struct{ ID string }
			}
			require.NoError(t, json.Unmarshal([]byte(response), &created))
			require.NotEmpty(t, created.AppConnection.ID)
			lookup := root + "/" + created.AppConnection.ID + "/" + tc.path
			validate = false
			for _, probe := range []struct {
				status        int
				payload, want string
			}{
				{http.StatusOK, tc.found, tc.want},
				{http.StatusOK, tc.empty, tc.wantEmpty},
				{http.StatusUnauthorized, `{"errors":[]}`, tc.wantEmpty},
			} {
				status, payload = probe.status, probe.payload
				response := f.request(t, http.MethodGet, lookup, "", auth.AuthModeOAuth, http.StatusOK)
				require.JSONEq(t, probe.want, response)
				require.Equal(t, route.ReadLimit, f.bucket)
			}
		})
	}
}
