package apiauth

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

const testAuthSecret = "route-auth-test-secret"

type fakeResourceTokens struct {
	scim     map[string]*ScimToken
	gateways map[string]*ResourceToken
	relays   map[string]*ResourceToken
	kmip     map[string]*ResourceToken
	proxies  map[string]*ResourceToken
}

func (f *fakeResourceTokens) FindScimToken(_ context.Context, id string) (*ScimToken, error) {
	return f.scim[id], nil
}
func (f *fakeResourceTokens) FindGateway(_ context.Context, id string) (*ResourceToken, error) {
	return f.gateways[id], nil
}
func (f *fakeResourceTokens) FindRelay(_ context.Context, id string) (*ResourceToken, error) {
	return f.relays[id], nil
}
func (f *fakeResourceTokens) FindKmipServer(_ context.Context, id, orgID string) (*ResourceToken, error) {
	if server := f.kmip[id]; server != nil && server.OrgID == orgID {
		return server, nil
	}
	return nil, nil
}
func (f *fakeResourceTokens) FindAgentVaultProxy(_ context.Context, id string) (*ResourceToken, error) {
	return f.proxies[id], nil
}

type jsonErrorHandler struct{}

func (jsonErrorHandler) HandleError(w http.ResponseWriter, _ *http.Request, status int, err error) {
	body := map[string]any{"statusCode": status, "message": err.Error()}
	var domainErr *errutil.Error
	if errors.As(err, &domainErr) {
		body = map[string]any{"statusCode": domainErr.Status, "error": domainErr.Name, "message": domainErr.Message}
		status = domainErr.Status
	}
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

func newRouteAuthenticator(store ResourceTokenStore) *ApiAuthenticator {
	a := NewApiAuthenticator(slog.New(slog.NewTextHandler(io.Discard, nil)), nil, testAuthSecret, nil, nil, jsonErrorHandler{})
	a.SetResourceTokenStore(store)
	return a
}

func signTestToken(t *testing.T, secret string, claims jwt.MapClaims) string {
	t.Helper()
	token, err := jwt.NewWithClaims(jwt.SigningMethodHS256, claims).SignedString([]byte(secret))
	if err != nil {
		t.Fatalf("sign token: %v", err)
	}
	return token
}

type routeAuthResult struct {
	status   int
	body     map[string]any
	identity *auth.Identity
}

func runRouteAuth(a *ApiAuthenticator, modes []auth.AuthMode, allowNoOrg bool, target string, headers map[string]string) routeAuthResult {
	var result routeAuthResult
	handler := a.RouteAuth(modes, allowNoOrg)(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		result.identity, _ = auth.IdentityFromContext(r.Context())
		w.WriteHeader(http.StatusOK)
	}))
	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, target, http.NoBody)
	for name, value := range headers {
		req.Header.Set(name, value)
	}
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	result.status = rec.Code
	_ = json.Unmarshal(rec.Body.Bytes(), &result.body)
	return result
}

func bearer(token string) map[string]string {
	return map[string]string{"Authorization": "Bearer " + token}
}

func assertRejected(t *testing.T, got routeAuthResult, status int, name, message string) {
	t.Helper()
	if got.identity != nil {
		t.Fatalf("handler ran with identity %+v, want rejection", got.identity)
	}
	if got.status != status || got.body["error"] != name || got.body["message"] != message {
		t.Fatalf("got %d %v, want %d {error:%q message:%q}", got.status, got.body, status, name, message)
	}
}

func TestRouteAuth_MissingToken(t *testing.T) {
	a := newRouteAuthenticator(&fakeResourceTokens{})
	got := runRouteAuth(a, []auth.AuthMode{auth.AuthModeJWT}, false, "/api/v1/things", nil)
	assertRejected(t, got, 401, "UnauthorizedError", "Token missing")
}

func TestRouteAuth_SkippedPathIsTreatedAsUnauthenticated(t *testing.T) {
	orgID, gatewayID := uuid.NewString(), uuid.NewString()
	a := newRouteAuthenticator(&fakeResourceTokens{gateways: map[string]*ResourceToken{gatewayID: {ID: gatewayID, OrgID: orgID}}})
	token := signTestToken(t, testAuthSecret, jwt.MapClaims{"authTokenType": "gatewayAccessToken", "gatewayId": gatewayID, "orgId": orgID, "tokenVersion": 0})
	got := runRouteAuth(a, []auth.AuthMode{auth.AuthModeGatewayAccessToken}, false, "/api/v2/relays/login", bearer(token))
	assertRejected(t, got, 401, "UnauthorizedError", "Token missing")
}

func TestRouteAuth_APIKeyHeaderRejected(t *testing.T) {
	a := newRouteAuthenticator(&fakeResourceTokens{})
	got := runRouteAuth(a, []auth.AuthMode{auth.AuthModeJWT}, false, "/api/v1/things", map[string]string{"X-API-Key": "ak.123"})
	assertRejected(t, got, 400, "BadRequest", apiKeyUnsupportedMessage)
}

func TestRouteAuth_TokenErrors(t *testing.T) {
	a := newRouteAuthenticator(&fakeResourceTokens{})
	expired := signTestToken(t, testAuthSecret, jwt.MapClaims{"authTokenType": "accessToken", "exp": time.Now().Add(-time.Hour).Unix()})
	otherKey := signTestToken(t, "another-secret", jwt.MapClaims{"authTokenType": "accessToken"})
	cases := []struct{ name, token, message string }{
		{"expired", expired, tokenExpiredMessage},
		{"malformed", "not-a-jwt", tokenMalformedMessage},
		{"other key", otherKey, InvalidSignatureMessage(false, "")},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := runRouteAuth(a, []auth.AuthMode{auth.AuthModeJWT}, false, "/api/v1/things", bearer(tc.token))
			assertRejected(t, got, 403, "TokenError", tc.message)
		})
	}
}

func TestRouteAuth_UserTokenGuards(t *testing.T) {
	a := newRouteAuthenticator(&fakeResourceTokens{})
	cases := []struct {
		name    string
		claims  jwt.MapClaims
		message string
	}{
		{"removed mcp product", jwt.MapClaims{"authTokenType": "accessToken", "mcp": true}, removedAgentSentinelMessage},
		{"other resource server", jwt.MapClaims{"authTokenType": "accessToken", "oauthResourceKind": "agent-vault"}, otherResourceServerMessage},
		{"mcp audience off the mcp endpoint", jwt.MapClaims{"authTokenType": "accessToken", "oauthClientId": "client", "aud": "https://app/api/mcp"}, mcpOnlyTokenMessage},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := runRouteAuth(a, []auth.AuthMode{auth.AuthModeJWT, auth.AuthModeOAuth}, false, "/api/v1/things", bearer(signTestToken(t, testAuthSecret, tc.claims)))
			assertRejected(t, got, 401, "UnauthorizedError", tc.message)
		})
	}
}

func TestRouteAuth_UnknownTokenTypeIsUnauthenticated(t *testing.T) {
	a := newRouteAuthenticator(&fakeResourceTokens{})
	token := signTestToken(t, testAuthSecret, jwt.MapClaims{"authTokenType": "refreshToken"})
	got := runRouteAuth(a, []auth.AuthMode{auth.AuthModeJWT}, false, "/api/v1/things", bearer(token))
	assertRejected(t, got, 401, "UnauthorizedError", "Token missing")
}

func TestRouteAuth_GatewayToken(t *testing.T) {
	orgID, gatewayID := uuid.NewString(), uuid.NewString()
	a := newRouteAuthenticator(&fakeResourceTokens{gateways: map[string]*ResourceToken{gatewayID: {ID: gatewayID, OrgID: orgID, TokenVersion: 2}}})
	claims := func(id string, version int) string {
		return signTestToken(t, testAuthSecret, jwt.MapClaims{"authTokenType": "gatewayAccessToken", "gatewayId": id, "orgId": orgID, "tokenVersion": version})
	}
	modes := []auth.AuthMode{auth.AuthModeGatewayAccessToken}

	got := runRouteAuth(a, modes, false, "/api/v2/gateways/heartbeat", bearer(claims(gatewayID, 2)))
	if got.status != 200 || got.identity == nil {
		t.Fatalf("got %d %v, want the handler to run", got.status, got.body)
	}
	id := got.identity
	if id.AuthMode != auth.AuthModeGatewayAccessToken || id.Actor != auth.ActorTypeGateway || id.ActorID.String() != gatewayID ||
		id.OrgID.String() != orgID || id.RootOrgID != id.OrgID || id.ParentOrgID != id.OrgID || id.TokenVersion != 2 {
		t.Fatalf("unexpected identity %+v", id)
	}

	assertRejected(t, runRouteAuth(a, modes, false, "/x", bearer(claims(gatewayID, 1))), 401, "UnauthorizedError", "Gateway token has been revoked")
	missing := uuid.NewString()
	assertRejected(t, runRouteAuth(a, modes, false, "/x", bearer(claims(missing, 2))), 404, "NotFound", "Gateway "+missing+" not found")

	forbidden := runRouteAuth(a, []auth.AuthMode{auth.AuthModeJWT}, false, "/api/v1/things?x=1", bearer(claims(gatewayID, 2)))
	assertRejected(t, forbidden, 403, "Forbidden access to /api/v1/things?x=1", defaultAccessDeniedMessage)
}

func TestRouteAuth_RelayToken(t *testing.T) {
	orgID, relayID := uuid.NewString(), uuid.NewString()
	a := newRouteAuthenticator(&fakeResourceTokens{relays: map[string]*ResourceToken{relayID: {ID: relayID, OrgID: orgID, TokenVersion: 1}}})
	claims := func(id, org string, version int) string {
		return signTestToken(t, testAuthSecret, jwt.MapClaims{"authTokenType": "relayAccessToken", "relayId": id, "orgId": org, "tokenVersion": version})
	}
	modes := []auth.AuthMode{auth.AuthModeRelayAccessToken}

	if got := runRouteAuth(a, modes, false, "/x", bearer(claims(relayID, orgID, 1))); got.identity == nil || got.identity.Actor != auth.ActorTypeRelay {
		t.Fatalf("got %d %v, want a relay actor", got.status, got.body)
	}
	assertRejected(t, runRouteAuth(a, modes, false, "/x", bearer(claims(relayID, orgID, 0))), 401, "UnauthorizedError", "Relay token has been revoked")
	assertRejected(t, runRouteAuth(a, modes, false, "/x", bearer(claims(relayID, uuid.NewString(), 1))), 401, "UnauthorizedError", "Relay token org mismatch")
	missing := uuid.NewString()
	assertRejected(t, runRouteAuth(a, modes, false, "/x", bearer(claims(missing, orgID, 1))), 404, "NotFound", "Relay with ID "+missing+" not found")
}

func TestRouteAuth_KmipServerToken(t *testing.T) {
	orgID, serverID := uuid.NewString(), uuid.NewString()
	a := newRouteAuthenticator(&fakeResourceTokens{kmip: map[string]*ResourceToken{serverID: {ID: serverID, OrgID: orgID, TokenVersion: 3}}})
	claims := func(org string, version int) string {
		return signTestToken(t, testAuthSecret, jwt.MapClaims{"authTokenType": "kmipServerAccessToken", "kmipServerId": serverID, "orgId": org, "tokenVersion": version})
	}
	modes := []auth.AuthMode{auth.AuthModeKmipServerAccessToken}

	if got := runRouteAuth(a, modes, false, "/x", bearer(claims(orgID, 3))); got.identity == nil || got.identity.Actor != auth.ActorTypeKmipServer {
		t.Fatalf("got %d %v, want a KMIP server actor", got.status, got.body)
	}
	assertRejected(t, runRouteAuth(a, modes, false, "/x", bearer(claims(orgID, 2))), 401, "UnauthorizedError", "KMIP server token has been revoked")
	assertRejected(t, runRouteAuth(a, modes, false, "/x", bearer(claims(uuid.NewString(), 3))), 404, "NotFound", "KMIP server "+serverID+" not found")
}

func TestRouteAuth_AgentVaultProxyToken(t *testing.T) {
	orgID, proxyID := uuid.NewString(), uuid.NewString()
	a := newRouteAuthenticator(&fakeResourceTokens{proxies: map[string]*ResourceToken{proxyID: {ID: proxyID, OrgID: orgID, TokenVersion: 1}}})
	claims := func(id, org string, version int) string {
		return signTestToken(t, testAuthSecret, jwt.MapClaims{"authTokenType": "agentVaultProxyAccessToken", "agentVaultProxyId": id, "orgId": org, "tokenVersion": version})
	}
	modes := []auth.AuthMode{auth.AuthModeAgentVaultProxyAccessToken}

	if got := runRouteAuth(a, modes, false, "/x", bearer(claims(proxyID, orgID, 1))); got.identity == nil || got.identity.Actor != auth.ActorTypeAgentVaultProxy {
		t.Fatalf("got %d %v, want an Agent Vault proxy actor", got.status, got.body)
	}
	assertRejected(t, runRouteAuth(a, modes, false, "/x", bearer(claims(proxyID, orgID, 0))), 401, "ProxyTokenRejected", "This Agent Vault token has been revoked")
	assertRejected(t, runRouteAuth(a, modes, false, "/x", bearer(claims(uuid.NewString(), orgID, 1))), 401, "ProxyTokenRejected", "This Agent Vault token has been revoked")
	assertRejected(t, runRouteAuth(a, modes, false, "/x", bearer(claims(proxyID, uuid.NewString(), 1))), 401, "ProxyTokenRejected", "Agent Vault proxy token org mismatch")
}

func TestRouteAuth_ScimToken(t *testing.T) {
	orgID, liveID, expiredID := uuid.NewString(), uuid.NewString(), uuid.NewString()
	a := newRouteAuthenticator(&fakeResourceTokens{scim: map[string]*ScimToken{
		liveID:    {ID: liveID, OrgID: orgID, TTLDays: 0, CreatedAt: time.Now().AddDate(-5, 0, 0)},
		expiredID: {ID: expiredID, OrgID: orgID, TTLDays: 1, CreatedAt: time.Now().AddDate(0, 0, -2)},
	}})
	claims := func(id string) string {
		return signTestToken(t, testAuthSecret, jwt.MapClaims{"authTokenType": "scimToken", "scimTokenId": id})
	}
	modes := []auth.AuthMode{auth.AuthModeSCIMToken}

	got := runRouteAuth(a, modes, false, "/api/v1/scim/Users", bearer(claims(liveID)))
	if got.identity == nil || got.identity.Actor != auth.ActorTypeSCIMClient || got.identity.OrgID.String() != orgID || got.identity.ActorID.String() != liveID {
		t.Fatalf("got %d %v %+v, want a SCIM client actor", got.status, got.body, got.identity)
	}

	assertRejected(t, runRouteAuth(a, modes, false, "/x", bearer(claims(uuid.NewString()))), 401, "UnauthorizedError", defaultAccessDeniedMessage)

	expired := runRouteAuth(a, modes, false, "/x", bearer(claims(expiredID)))
	if expired.identity != nil || expired.status != 401 || expired.body["detail"] != "The access token expired" || expired.body["status"] != float64(401) {
		t.Fatalf("got %d %v, want the SCIM expired error", expired.status, expired.body)
	}
}

func TestVerifyRouteAuth_OrgScoping(t *testing.T) {
	jwtOnly := map[auth.AuthMode]bool{auth.AuthModeJWT: true, auth.AuthModeOAuth: true, auth.AuthModeIdentityAccessToken: true}
	orgless := &auth.Identity{AuthMode: auth.AuthModeJWT, Actor: auth.ActorTypeUser}

	var domainErr *errutil.Error
	err := verifyRouteAuth(orgless, jwtOnly, false, "/api/v1/things")
	if !errors.As(err, &domainErr) || domainErr.Status != 401 || domainErr.Name != "/api/v1/things Unauthorized Access, no organization found in request" {
		t.Fatalf("got %v, want the no-organization refusal", err)
	}
	if err := verifyRouteAuth(orgless, jwtOnly, true, "/api/v1/things"); err != nil {
		t.Fatalf("requireOrg=false must admit an org-less session, got %v", err)
	}

	noMethod := &auth.Identity{AuthMode: auth.AuthModeOAuth, Actor: auth.ActorTypeUser, OrgID: uuid.New()}
	err = verifyRouteAuth(noMethod, jwtOnly, false, "/x")
	if !errors.As(err, &domainErr) || domainErr.Status != 401 || domainErr.Name != "No auth method defined" {
		t.Fatalf("got %v, want the no-auth-method refusal", err)
	}

	identity := &auth.Identity{AuthMode: auth.AuthModeIdentityAccessToken, Actor: auth.ActorTypeIdentity}
	if err := verifyRouteAuth(identity, jwtOnly, false, "/x"); err != nil {
		t.Fatalf("org scoping applies to user tokens only, got %v", err)
	}
}

func TestInvalidSignatureMessage(t *testing.T) {
	const base = "The access token's signature could not be verified. It may have been issued by a different Infisical instance"
	cases := []struct {
		cloud  bool
		region string
		want   string
	}{
		{false, "us", base + "."},
		{true, "us", base + ": this is US Cloud (https://app.infisical.com); if your organization is on EU Cloud, use https://eu.infisical.com."},
		{true, "eu", base + ": this is EU Cloud (https://eu.infisical.com); if your organization is on US Cloud, use https://app.infisical.com."},
		{true, "", base + ": if your organization is on Infisical Cloud, use the region that issued it (US: https://app.infisical.com, EU: https://eu.infisical.com)."},
	}
	for _, tc := range cases {
		if got := InvalidSignatureMessage(tc.cloud, tc.region); got != tc.want {
			t.Errorf("InvalidSignatureMessage(%v, %q) = %q, want %q", tc.cloud, tc.region, got, tc.want)
		}
	}
}

func TestSkipsAuthInjection(t *testing.T) {
	skipped := []string{
		"/.well-known/est/abc/simpleenroll", "/api/v3/auth/login1", "/api/v1/pki/scep/x/pkiclient.exe",
		"/cep/applications/a", "/ces/applications/a", "/api/v1/oauth/token", "/api/v2/relays/login",
		"/api/v1/agent-vault/session/revoke", "/api/agent-vault/projects/p1/mcp", "/api/agent-vault/projects/p1/mcp/",
		"/api/v1/workflow-integrations/microsoft-teams/message-endpoint/x", "/api/v1/ssh/ca", "/api/v1/ai/mcp/servers",
	}
	for _, path := range skipped {
		if !SkipsAuthInjection(path) {
			t.Errorf("SkipsAuthInjection(%q) = false, want true", path)
		}
	}
	authenticated := []string{
		"/api/v3/auth/select-organization", "/api/v1/projects", "/api/agent-vault/projects/p1/other/mcp",
		"/api/agent-vault/projects//mcp", "/api/v1/oauth/token/extra",
	}
	for _, path := range authenticated {
		if SkipsAuthInjection(path) {
			t.Errorf("SkipsAuthInjection(%q) = true, want false", path)
		}
	}
}
