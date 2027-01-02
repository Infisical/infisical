package handler

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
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

func TestGCPServiceAccountImpersonation(t *testing.T) {
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	require.NoError(t, err)
	credentialJSON, err := json.Marshal(map[string]string{
		"type":         "service_account",
		"client_email": "source@example.com",
		"private_key":  string(pem.EncodeToMemory(&pem.Block{Type: "RSA PRIVATE KEY", Bytes: x509.MarshalPKCS1PrivateKey(key)})),
		"token_uri":    "https://oauth2.googleapis.com/token",
	})
	require.NoError(t, err)

	var failImpersonation atomic.Bool
	var requests atomic.Int64
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.URL.Path == "/token":
			assert.Equal(t, http.MethodPost, r.Method)
			_, _ = fmt.Fprint(w, `{"access_token":"source-token","token_type":"Bearer","expires_in":3600}`)
		case strings.HasSuffix(r.URL.Path, ":generateAccessToken"):
			assert.Equal(t, http.MethodPost, r.Method)
			assert.Equal(t, "Bearer source-token", r.Header.Get("Authorization"))
			if failImpersonation.Load() {
				w.WriteHeader(http.StatusForbidden)
				_, _ = fmt.Fprint(w, `{"error":{"message":"Access denied"}}`)
				return
			}
			_, _ = fmt.Fprint(w, `{"accessToken":"impersonated-token","expireTime":"2099-01-01T00:00:00Z"}`)
		case r.URL.Path == "/v1/projects":
			assert.Equal(t, "Bearer impersonated-token", r.Header.Get("Authorization"))
			_, _ = fmt.Fprint(w, `{"projects":[]}`)
		default:
			t.Errorf("unexpected GCP endpoint: %s", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(upstream.Close)
	target, err := url.Parse(upstream.URL)
	require.NoError(t, err)
	client := (egress.Policy{AllowInternal: true}).HTTPClient(0)
	f := newRouteFixture(t, func(req *http.Request) (*http.Response, error) {
		proxy := req.Clone(req.Context())
		proxy.URL.Host, proxy.URL.Scheme = target.Host, target.Scheme
		return client.Do(proxy)
	}, func(deps *registry.Deps) {
		deps.SiteURL = "https://self.example"
		deps.Env = func(context.Context) (registry.Env, error) {
			return registry.Env{"INF_APP_CONNECTION_GCP_SERVICE_ACCOUNT_CREDENTIAL": string(credentialJSON)}, nil
		}
	})

	body := func(email string) string {
		return fmt.Sprintf(`{"name":"gcp-impersonation","method":"service-account-impersonation","credentials":{"serviceAccountEmail":%q}}`, email)
	}
	f.request(t, http.MethodPost, "/gcp", body("other@example.com"), auth.AuthModeJWT, http.StatusBadRequest)
	require.Zero(t, requests.Load())
	f.request(t, http.MethodPost, "/gcp", `{"name":"gcp-federation","method":"workload-identity-federation","credentials":{"workloadIdentityProvider":"projects/123456/locations/global/workloadIdentityPools/pool/providers/provider"}}`, auth.AuthModeJWT, http.StatusNotImplemented)
	require.Zero(t, requests.Load())
	email := "account-" + f.actor.OrgID.String()[:13] + "@example.com"
	failImpersonation.Store(true)
	f.request(t, http.MethodPost, "/gcp", body(email), auth.AuthModeJWT, http.StatusBadRequest)
	require.Zero(t, f.store.Len())
	failImpersonation.Store(false)
	created := f.request(t, http.MethodPost, "/gcp", body(email), auth.AuthModeJWT, http.StatusOK)
	var result struct{ AppConnection struct{ ID string } }
	require.NoError(t, json.Unmarshal([]byte(created), &result))
	require.NotEmpty(t, result.AppConnection.ID)
	path := "/gcp/" + result.AppConnection.ID + "/secret-manager-projects"
	require.JSONEq(t, `[]`, f.request(t, http.MethodGet, path, "", auth.AuthModeOAuth, http.StatusOK))
}

func TestCloudProviderRoutes(t *testing.T) {
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	require.NoError(t, err)
	privateKey := string(pem.EncodeToMemory(&pem.Block{Type: "RSA PRIVATE KEY", Bytes: x509.MarshalPKCS1PrivateKey(key)}))
	type lookup struct {
		path, upstream, found, want, empty, wantEmpty string
		oauth                                         bool
		fail                                          int
	}
	type testcase struct {
		app, method, credentials, validator string
		lookups                             []lookup
	}
	for _, tc := range []testcase{
		{"aws", "access-key", `{"accessKeyId":"fixture","secretAccessKey":"fixture-key"}`, "GetCallerIdentity", []lookup{
			{"kms-keys?region=us-east-1&destination=aws-secrets-manager", "TrentService.ListAliases", `{"Aliases":[{"AliasName":"alias/customer","TargetKeyId":"key-id"}]}`, `{"kmsKeys":[{"alias":"alias/customer","id":"key-id"}]}`, `{"Aliases":[]}`, `{"kmsKeys":[]}`, true, 500},
			{"users", "ListUsers", `<ListUsersResponse><ListUsersResult><Users><member><UserName>example</UserName><Arn>arn:example</Arn></member></Users></ListUsersResult></ListUsersResponse>`, `{"iamUsers":[{"UserName":"example","Arn":"arn:example"}]}`, `<ListUsersResponse><ListUsersResult><Users/></ListUsersResult></ListUsersResponse>`, `{"iamUsers":[]}`, true, 500},
		}},
		{"gcp", "workload-identity-federation", `{"workloadIdentityProvider":"projects/123456/locations/global/workloadIdentityPools/pool/providers/provider"}`, "", []lookup{
			{"secret-manager-projects", "/v1/projects", `{"projects":[{"projectId":"test-project","name":"Test"}]}`, `[{"id":"test-project","name":"Test"}]`, `{}`, `[]`, true, 200},
			{"certificate-manager-projects", "/v1/projects", `{"projects":[{"projectId":"test-project","name":"Test"}]}`, `[{"id":"test-project","name":"Test"}]`, `{}`, `[]`, false, 400},
			{"cloud-dns-projects", "/v1/projects", `{"projects":[{"projectId":"test-project","name":"Test"}]}`, `[{"id":"test-project","name":"Test"}]`, `{}`, `[]`, false, 400},
			{"secret-manager-project-locations?projectId=test-project", "/v1/projects/test-project/locations", `{"locations":[{"locationId":"id","displayName":"Place"}]}`, `[{"locationId":"id","displayName":"Place"}]`, `{}`, `[]`, true, 200},
			{"certificate-manager-locations?gcpProjectId=test-project", "/v1/projects/test-project/locations", `{"locations":[{"locationId":"regional"},{"locationId":"global"}]}`, `[{"locationId":"global","displayName":"global"},{"locationId":"regional","displayName":"regional"}]`, `{}`, `[]`, false, 400},
			{"certificate-maps?gcpProjectId=test-project", "/v1/projects/test-project/locations/global/certificateMaps", `{"certificateMaps":[{"name":"items/map","description":"Demo"}]}`, `[{"name":"map","description":"Demo"}]`, `{}`, `[]`, false, 400},
			{"cloud-dns-zones?gcpProjectId=test-project", "/dns/v1/projects/test-project/managedZones", `{"managedZones":[{"name":"public","dnsName":"demo.example.","visibility":"public"},{"name":"private","dnsName":"private.example.","visibility":"private"}]}`, `[{"id":"projects/test-project/managedZones/public","name":"public","dnsName":"demo.example"}]`, `{}`, `[]`, false, 400},
		}},
		{"github", "github-app", `{"code":"code","installationId":"42","host":"ignored.example"}`, "/user/installations", []lookup{
			{"repositories", "/installation/repositories", `{"repositories":[{"id":2,"name":"repo","owner":{"id":3,"login":"org","type":"Organization"}}]}`, `{"repositories":[{"id":2,"name":"repo","owner":{"id":3,"login":"org"}}]}`, `{}`, `{"repositories":[]}`, true, 500},
			{"organizations", "/installation/repositories", `{"repositories":[{"id":2,"owner":{"id":3,"login":"org","type":"Organization"}}]}`, `{"organizations":[{"id":3,"login":"org"}]}`, `{}`, `{"organizations":[]}`, true, 500},
			{"environments?repo=repo&owner=org", "/repos/org/repo/environments", `{"environments":[{"id":2,"name":"Prod"}]}`, `{"environments":[{"id":2,"name":"Prod"}]}`, `{}`, `{"environments":[]}`, true, 200},
		}},
		{"github-radar", "github-app", `{"code":"code","installationId":"42"}`, "/user/installations", []lookup{
			{"repositories", "/installation/repositories", `{"repositories":[{"id":2,"name":"repo","full_name":"org/repo"}]}`, `{"repositories":[{"id":2,"name":"org/repo"}]}`, `{}`, `{"repositories":[]}`, true, 500},
		}},
	} {
		t.Run(tc.app, func(t *testing.T) {
			type reply struct {
				path, body string
				status     int
			}
			var current atomic.Pointer[reply]
			var requests atomic.Int64
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				requests.Add(1)
				path := r.URL.Path
				w.Header().Set("Content-Type", "application/json")
				if tc.app == "aws" {
					path = r.Header.Get("X-Amz-Target")
					if path == "" {
						assert.NoError(t, r.ParseForm())
						path = r.Form.Get("Action")
						w.Header().Set("Content-Type", "text/xml")
					}
					assert.Contains(t, r.Header.Get("Authorization"), "Credential=fixture/")
				}
				switch {
				case path == "/login/oauth/access_token":
					assert.Equal(t, map[bool]string{true: "GET", false: "POST"}[tc.app == "github-radar"], r.Method)
					_, _ = fmt.Fprint(w, `{"access_token":"user-token"}`)
				case path == "/app/installations/42/access_tokens":
					assert.True(t, strings.HasPrefix(r.Header.Get("Authorization"), "Bearer ey"))
					_, _ = fmt.Fprint(w, `{"token":"installation-token"}`)
				case path == "/v1/token":
					assert.Equal(t, http.MethodPost, r.Method)
					_, _ = fmt.Fprint(w, `{"access_token":"gcp-token","expires_in":3600}`)
				case strings.Contains(path, "/services/"):
					_, _ = fmt.Fprint(w, `{"state":"ENABLED"}`)
				case path == "TrentService.DescribeKey":
					_, _ = fmt.Fprint(w, `{"KeyMetadata":{"KeyUsage":"ENCRYPT_DECRYPT","KeySpec":"SYMMETRIC_DEFAULT"}}`)
				default:
					c := current.Load()
					assert.Equal(t, c.path, path)
					if tc.app == "gcp" {
						assert.Equal(t, "Bearer gcp-token", r.Header.Get("Authorization"))
					}
					if strings.HasPrefix(tc.app, "github") {
						token := "installation-token"
						if path == tc.validator {
							token = "user-token"
						}
						assert.Equal(t, "Bearer "+token, r.Header.Get("Authorization"))
					}
					w.WriteHeader(c.status)
					_, _ = fmt.Fprint(w, c.body)
				}
			}))
			t.Cleanup(upstream.Close)
			target, err := url.Parse(upstream.URL)
			require.NoError(t, err)
			client := (egress.Policy{AllowInternal: true}).HTTPClient(0)
			f := newRouteFixture(t, func(req *http.Request) (*http.Response, error) {
				require.NotEqual(t, "ignored.example", req.URL.Hostname())
				require.NotEqual(t, "api.ignored.example", req.URL.Hostname())
				proxy := req.Clone(req.Context())
				proxy.URL.Host, proxy.URL.Scheme = target.Host, target.Scheme
				return client.Do(proxy)
			}, func(deps *registry.Deps) {
				deps.SiteURL = "https://self.example"
				deps.Env = func(context.Context) (registry.Env, error) {
					return registry.Env{"INF_APP_CONNECTION_GITHUB_RADAR_APP_CLIENT_ID": "radar", "INF_APP_CONNECTION_GITHUB_RADAR_APP_CLIENT_SECRET": "fixture-key"}, nil
				}
				deps.ResolveGitHubApp = func(_ context.Context, p models.Provider, _ *uuid.UUID, _ uuid.UUID, _ string) (*registry.GitHubAppCredentials, error) {
					assert.Equal(t, models.Provider(tc.app), p)
					return &registry.GitHubAppCredentials{AppID: "7", ClientID: "app", ClientSecret: "fixture-key", PrivateKey: privateKey}, nil
				}
				deps.SignOIDCToken = func(_ context.Context, id, _ uuid.UUID, _ string, audience string) (string, error) {
					assert.NotEqual(t, uuid.Nil, id)
					assert.Contains(t, audience, "https://iam.googleapis.com/projects/123456/")
					return "test-subject", nil
				}
			})
			root := "/" + tc.app
			body := func(credentials string) string {
				return fmt.Sprintf(`{"name":"cloud-provider","method":%q,"credentials":%s}`, tc.method, credentials)
			}
			f.request(t, http.MethodPost, root, body(`{}`), auth.AuthModeJWT, http.StatusUnprocessableEntity)
			require.Zero(t, requests.Load())
			switch tc.app {
			case "aws":
				current.Store(&reply{tc.validator, `<ErrorResponse><Error><Code>InvalidClientTokenId</Code><Message>Bad key</Message></Error></ErrorResponse>`, 403})
				f.request(t, http.MethodPost, root, body(tc.credentials), auth.AuthModeJWT, http.StatusInternalServerError)
				current.Store(&reply{tc.validator, `<GetCallerIdentityResponse><GetCallerIdentityResult><Account>123</Account></GetCallerIdentityResult></GetCallerIdentityResponse>`, 200})
			case "github", "github-radar":
				current.Store(&reply{tc.validator, `{"installations":[]}`, 200})
				f.request(t, http.MethodPost, root, body(tc.credentials), auth.AuthModeJWT, http.StatusForbidden)
				current.Store(&reply{tc.validator, `{"installations":[{"id":42}]}`, 200})
			}
			require.Zero(t, f.store.Len())
			created := f.request(t, http.MethodPost, root, body(tc.credentials), auth.AuthModeJWT, http.StatusOK)
			var result struct{ AppConnection struct{ ID string } }
			require.NoError(t, json.Unmarshal([]byte(created), &result))
			require.NotEmpty(t, result.AppConnection.ID)
			require.NotContains(t, created, "fixture-key")
			require.Equal(t, 1, f.store.Len())
			for _, l := range tc.lookups {
				t.Run(l.path, func(t *testing.T) {
					mode := auth.AuthModeJWT
					if l.oauth {
						mode = auth.AuthModeOAuth
					}
					path := root + "/" + result.AppConnection.ID + "/" + l.path
					current.Store(&reply{l.upstream, l.found, 200})
					require.JSONEq(t, l.want, f.request(t, http.MethodGet, path, "", mode, http.StatusOK))
					require.Equal(t, route.ReadLimit, f.bucket)
					current.Store(&reply{l.upstream, l.empty, 200})
					require.JSONEq(t, l.wantEmpty, f.request(t, http.MethodGet, path, "", mode, http.StatusOK))
					current.Store(&reply{l.upstream, `{}`, 404})
					errorResponse := f.request(t, http.MethodGet, path, "", mode, l.fail)
					switch l.fail {
					case http.StatusOK:
						require.JSONEq(t, l.wantEmpty, errorResponse)
					case http.StatusBadRequest:
						require.Contains(t, errorResponse, "was not found. Verify the project ID.")
					}
				})
			}
		})
	}
}
