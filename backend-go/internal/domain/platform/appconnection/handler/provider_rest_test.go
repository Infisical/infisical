package handler

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/egress"
	"github.com/infisical/api/internal/platform/httpx/route"
)

func TestRESTProviderRoutes(t *testing.T) {
	type lookupCase struct {
		path, upstream, found, want, empty, wantEmpty string
		errorStatus                                   int
		errorBody                                     string
	}

	for _, tc := range []struct {
		app, method, credentials, authHeader, authValue, validatePath, validateBody string
		lookups                                                                     []lookupCase
	}{
		{"1password", "api-token", `{"instanceUrl":"https://provider.example","apiToken":"token"}`, "Authorization", "Bearer token", "/v1/vaults", `[]`,
			[]lookupCase{{"vaults", "/v1/vaults", `[{"id":"v","name":"Vault","type":"USER_CREATED","items":1,"attributeVersion":1,"contentVersion":1,"createdAt":"start","updatedAt":"end","extra":1}]`,
				`[{"id":"v","name":"Vault","type":"USER_CREATED","items":1,"attributeVersion":1,"contentVersion":1,"createdAt":"start","updatedAt":"end"}]`, `[]`, `[]`, 200, `[]`}}},
		{"bitbucket", "api-token", `{"email":"someone@example.test","apiToken":"token"}`, "Authorization", "Basic c29tZW9uZUBleGFtcGxlLnRlc3Q6dG9rZW4=", "/2.0/user", `{}`,
			[]lookupCase{
				{"workspaces?search=demo", "/2.0/user/workspaces", `{"values":[{"workspace":{"slug":"demo"}}]}`, `{"workspaces":[{"slug":"demo"}]}`, `{"values":[]}`, `{"workspaces":[]}`, 400, "Bitbucket's rate limit window is 1 hour"},
				{"repositories?workspaceSlug=org&search=demo", "/2.0/repositories/org", `{"values":[{"slug":"demo","full_name":"org/demo","uuid":"r"}]}`, `{"repositories":[{"slug":"demo","full_name":"org/demo","uuid":"r"}]}`, `{"values":[]}`, `{"repositories":[]}`, 400, "Bitbucket's rate limit window is 1 hour"},
				{"environments?workspaceSlug=org&repositorySlug=demo", "/2.0/repositories/org/demo/environments", `{"values":[{"slug":"dev","name":"Dev","uuid":"e"}]}`, `{"environments":[{"slug":"dev","name":"Dev","uuid":"e"}]}`, `{"values":[]}`, `{"environments":[]}`, 400, "Bitbucket's rate limit window is 1 hour"},
			}},
		{"circleci", "api-token", `{"apiToken":"token","host":"https://circleci.example:8443/ignored"}`, "Circle-Token", "token", "/api/v2/me", `{}`,
			[]lookupCase{{"projects", "/api/v2/me/collaborations", `[{"name":"org"},{"name":"empty"}]`, `{"organizations":[{"name":"org","projects":[{"name":"demo","id":"repo"}]},{"name":"empty","projects":[]}]}`, `[]`, `{"organizations":[]}`, 400, "Failed to fetch CircleCI organizations"}}},
		{"external-infisical", "machine-identity-universal-auth", `{"instanceUrl":"https://provider.example","machineIdentityClientId":"11f5962a-7b27-42dd-a28d-00f6afe10ac1","machineIdentityClientSecret":"token"}`, "Authorization", "Bearer external-token", "/api/v1/auth/universal-auth/login", `{"accessToken":"external-token"}`,
			[]lookupCase{
				{"projects", "/api/v1/projects", `{"projects":[{"id":"p","name":"Demo","slug":"demo"}]}`, `{"projects":[{"id":"p","name":"Demo","slug":"demo","environments":[]}]}`, `{}`, `{"projects":[]}`, 400, "Failed to list projects from remote Infisical"},
				{"projects/demo/environment-folder-tree", "/api/v1/projects/demo/environment-folder-tree", `{"dev":{"id":"e","name":"Development","slug":"dev","folders":[{"id":"f","name":"demo","path":"/demo"}]}}`, `{"dev":{"id":"e","name":"Development","slug":"dev","folders":[{"id":"f","name":"demo","path":"/demo"}]}}`, `{}`, `{}`, 400, "Failed to get folder tree from remote Infisical"},
			}},
		{"gitlab", "access-token", `{"instanceUrl":"https://provider.example","accessToken":"token","accessTokenType":"personal"}`, "Private-Token", "token", "/api/v4/user", `{"id":1}`,
			[]lookupCase{
				{"projects?search=demo&limit=10", "/api/v4/projects", `[{"id":10,"path_with_namespace":"org/demo"}]`, `[{"id":"10","name":"org/demo"}]`, `[]`, `[]`, 429, "GitLab rate limit reached while loading projects"},
				{"groups", "/api/v4/groups", `[{"id":10,"name":"demo","full_name":"Org / Demo","full_path":"org/demo"}]`, `[{"id":"10","name":"demo","fullName":"Org / Demo","fullPath":"org/demo"}]`, `[]`, `[]`, 429, "GitLab rate limit reached while loading groups"},
				{"groups/10/service-accounts", "/api/v4/groups/10/service_accounts", `[{"id":1,"name":"Connection","username":"own"},{"id":2,"name":"Demo","username":"demo"}]`, `[{"id":"2","name":"Demo","username":"demo"}]`, `[]`, `[]`, 429, "GitLab rate limit reached while loading service accounts"},
			}},
	} {
		t.Run(tc.app, func(t *testing.T) {
			type upstreamReply struct {
				call   string
				status int
				body   string
			}
			var reply atomic.Pointer[upstreamReply]
			var calls atomic.Int64
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls.Add(1)
				w.Header().Set("Content-Type", "application/json")
				current := reply.Load()
				if r.URL.Path == tc.validatePath && tc.app == "external-infisical" {
					assert.Equal(t, http.MethodPost, r.Method)
					var body map[string]string
					assert.NoError(t, json.NewDecoder(r.Body).Decode(&body))
					assert.Equal(t, "11f5962a-7b27-42dd-a28d-00f6afe10ac1", body["clientId"])
					assert.Equal(t, "token", body["clientSecret"])
				} else {
					assert.Equal(t, http.MethodGet, r.Method)
					assert.Equal(t, tc.authValue, r.Header.Get(tc.authHeader))
				}
				if r.URL.Path == tc.validatePath && current.call != tc.validatePath {
					_, _ = fmt.Fprint(w, tc.validateBody)
					return
				}
				if tc.app == "circleci" && r.URL.Path == "/api/v1.1/projects" {
					_, _ = fmt.Fprint(w, `[{"username":"org","reponame":"demo","vcs_url":"https://vcs.example/org/repo"}]`)
					return
				}
				assert.Equal(t, current.call, r.URL.Path)
				w.WriteHeader(current.status)
				_, _ = fmt.Fprint(w, current.body)
			}))
			t.Cleanup(upstream.Close)
			target, err := url.Parse(upstream.URL)
			require.NoError(t, err)
			client := (egress.Policy{AllowInternal: true}).HTTPClient(0)
			f := newRouteFixture(t, func(req *http.Request) (*http.Response, error) {
				if tc.app == "circleci" {
					require.Equal(t, "https://circleci.example", req.URL.Scheme+"://"+req.URL.Host)
				}
				proxy := req.Clone(req.Context())
				proxy.URL.Host, proxy.URL.Scheme = target.Host, target.Scheme
				return client.Do(proxy)
			})
			root := "/" + tc.app
			body := func(credentials string) string {
				return fmt.Sprintf(`{"name":"rest-provider","method":%q,"credentials":%s}`, tc.method, credentials)
			}
			f.request(t, http.MethodPost, root, body(`{}`), auth.AuthModeJWT, http.StatusUnprocessableEntity)
			require.Zero(t, calls.Load())
			reply.Store(&upstreamReply{tc.validatePath, http.StatusUnauthorized, `{}`})
			rejected := f.request(t, http.MethodPost, root, body(tc.credentials), auth.AuthModeJWT, http.StatusBadRequest)
			require.Contains(t, rejected, "Failed to validate credentials")
			require.Zero(t, f.store.Len())
			reply.Store(&upstreamReply{tc.validatePath, http.StatusOK, tc.validateBody})
			created := f.request(t, http.MethodPost, root, body(tc.credentials), auth.AuthModeJWT, http.StatusOK)
			var result struct{ AppConnection struct{ ID string } }
			require.NoError(t, json.Unmarshal([]byte(created), &result))
			require.NotEmpty(t, result.AppConnection.ID)
			require.Equal(t, 1, f.store.Len())
			require.NotContains(t, created, `"token"`)
			for _, lookup := range tc.lookups {
				t.Run(strings.Split(lookup.path, "?")[0], func(t *testing.T) {
					endpoint := root + "/" + result.AppConnection.ID + "/" + lookup.path
					reply.Store(&upstreamReply{lookup.upstream, http.StatusOK, lookup.found})
					require.JSONEq(t, lookup.want, f.request(t, http.MethodGet, endpoint, "", auth.AuthModeOAuth, http.StatusOK))
					require.Equal(t, route.ReadLimit, f.bucket)
					reply.Store(&upstreamReply{lookup.upstream, http.StatusOK, lookup.empty})
					require.JSONEq(t, lookup.wantEmpty, f.request(t, http.MethodGet, endpoint, "", auth.AuthModeOAuth, http.StatusOK))
					reply.Store(&upstreamReply{lookup.upstream, http.StatusTooManyRequests, `{}`})
					response := f.request(t, http.MethodGet, endpoint, "", auth.AuthModeOAuth, lookup.errorStatus)
					if lookup.errorStatus == http.StatusOK {
						require.JSONEq(t, lookup.errorBody, response)
					} else {
						require.Contains(t, response, lookup.errorBody)
					}
				})
			}
		})
	}
}
