// Package unported declares the Agent Vault runtime routes whose behavior is not in the Go backend yet: sessions,
// session logs, the session-token routes, the proxy agent, MCP gateways, OAuth and MCP authorization, and the managed
// MCP endpoint. Each keeps its TS path, method, auth, rate limit and operationId and answers 501, so a client gets a
// clear error instead of a 404 or a fake success.
package unported

import (
	"context"
	"net/http"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/ratelimit"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type sessionReq struct {
	SessionID string `path:"sessionId"`
}

type serviceReq struct {
	ServiceID string `path:"serviceId"`
}

type mcpGatewayReq struct {
	McpGatewayID string `path:"mcpGatewayId"`
}

type authorizationReq struct {
	AuthorizationID string `path:"authorizationId"`
}

type projectReq struct {
	ProjectID string `path:"projectId"`
}

var tags = []string{"Agent Vault"}

var (
	userAuth  = route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)
	readAuth  = route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
	jwtAuth   = route.Auth(auth.AuthModeJWT)
	proxyAuth = route.Auth(auth.AuthModeAgentVaultProxyAccessToken)
)

type spec struct {
	method      string
	path        string
	operationID string
	rateLimit   route.RateLimit
	auth        route.AuthSpec
	hidden      bool
}

func register[Req any](r *route.Router, s spec) {
	route.Register(r, route.Route[Req, route.Empty]{
		Method: s.method, Path: s.path, OperationID: s.operationID, Tags: tags, Hidden: s.hidden,
		RateLimit: s.rateLimit, Auth: s.auth,
		Handler: func(context.Context, *Req) (*route.Empty, error) {
			return nil, errutil.NotImplemented("%s is not available on this server yet", s.operationID)
		},
	})
}

// RegisterSessions is mounted at /api/v1/agent-vault/sessions.
func RegisterSessions(r *route.Router) {
	register[route.Empty](r, spec{http.MethodGet, "/", "listAgentVaultSessions", route.ReadLimit, readAuth, false})
	register[sessionReq](r, spec{http.MethodGet, "/{sessionId}", "getAgentVaultSession", route.ReadLimit, readAuth, false})
	register[route.Empty](r, spec{http.MethodPost, "/", "createAgentVaultSession", route.WriteLimit, userAuth, false})
	register[sessionReq](r, spec{http.MethodPatch, "/{sessionId}", "updateAgentVaultSession", route.WriteLimit, readAuth, false})
	register[sessionReq](r, spec{http.MethodPost, "/{sessionId}/revoke", "revokeAgentVaultSession", route.WriteLimit, readAuth, false})
	register[sessionReq](r, spec{http.MethodGet, "/{sessionId}/logs", "listAgentVaultSessionLogs", route.ReadLimit, readAuth, false})
	register[sessionReq](r, spec{http.MethodGet, "/{sessionId}/logs/tail", "tailAgentVaultSessionLogs", route.ReadLimit, readAuth, false})
}

// RegisterSessionToken is mounted at /api/v1/agent-vault/session. These routes authenticate with the session token
// alone, which the handler checks, so the route itself is public.
func RegisterSessionToken(r *route.Router) {
	register[route.Empty](r, spec{http.MethodGet, "/skills", "listAgentVaultSessionSkills", route.ReadLimit, route.AuthSpec{}, false})
	register[route.Empty](r, spec{http.MethodGet, "/services", "listAgentVaultSessionServices", route.ReadLimit, route.AuthSpec{}, false})
	register[route.Empty](r, spec{http.MethodGet, "/proxy-ca-fingerprints", "listAgentVaultSessionProxyCaFingerprints", route.ReadLimit, route.AuthSpec{}, true})
	register[route.Empty](r, spec{http.MethodPost, "/revoke", "revokeAgentVaultSessionByToken", route.WriteLimit, route.AuthSpec{}, false})
}

// RegisterProxyAgent is mounted at /api/v1/agent-vault/proxy.
func RegisterProxyAgent(r *route.Router) {
	register[route.Empty](r, spec{http.MethodPost, "/bootstrap", "bootstrapAgentVaultProxy", ratelimit.AgentVaultBootstrapLimit, proxyAuth, true})
	register[route.Empty](r, spec{http.MethodPost, "/usage", "reportAgentVaultProxyUsage", ratelimit.AgentVaultUsageLimit, proxyAuth, true})
	register[route.Empty](r, spec{http.MethodPost, "/heartbeat", "agentVaultProxyHeartbeat", ratelimit.AgentVaultHeartbeatLimit, proxyAuth, true})
	register[route.Empty](r, spec{http.MethodPost, "/resolve", "resolveAgentVaultSession", ratelimit.AgentVaultResolveSelectorLimit, proxyAuth, true})
	register[serviceReq](r, spec{http.MethodPost, "/services/{serviceId}/credential-refresh", "refreshAgentVaultServiceCredential", ratelimit.AgentVaultCredentialRefreshSelectorLimit, proxyAuth, true})
	register[serviceReq](r, spec{http.MethodPost, "/services/{serviceId}/missing-scopes", "reportAgentVaultServiceMissingScopes", ratelimit.AgentVaultCredentialRefreshSelectorLimit, proxyAuth, true})
	register[sessionReq](r, spec{http.MethodPost, "/sessions/{sessionId}/logs/chunks", "createAgentVaultSessionLogChunkUploadUrl", ratelimit.AgentVaultSessionLogChunkLimit, proxyAuth, true})
}

// RegisterMcpGateways is mounted at /api/v1/agent-vault/mcp-gateways.
func RegisterMcpGateways(r *route.Router) {
	register[route.Empty](r, spec{http.MethodGet, "/", "listAgentVaultMcpGateways", route.ReadLimit, readAuth, false})
	register[route.Empty](r, spec{http.MethodPost, "/", "createAgentVaultMcpGateway", route.WriteLimit, userAuth, false})
	register[mcpGatewayReq](r, spec{http.MethodPatch, "/{mcpGatewayId}", "updateAgentVaultMcpGateway", route.WriteLimit, userAuth, false})
	register[mcpGatewayReq](r, spec{http.MethodDelete, "/{mcpGatewayId}", "deleteAgentVaultMcpGateway", route.WriteLimit, userAuth, false})
	register[mcpGatewayReq](r, spec{http.MethodPost, "/{mcpGatewayId}/token-auth/mcp-gateway-token", "rotateAgentVaultMcpGatewayToken", route.WriteLimit, userAuth, false})
	register[mcpGatewayReq](r, spec{http.MethodPost, "/{mcpGatewayId}/revoke", "revokeAgentVaultMcpGatewayAccess", route.WriteLimit, userAuth, false})
}

// RegisterOauth is mounted at /api/v1/agent-vault/oauth.
func RegisterOauth(r *route.Router) {
	register[route.Empty](r, spec{http.MethodPost, "/authorizations", "createAgentVaultOauthAuthorization", route.WriteLimit, jwtAuth, true})
	register[authorizationReq](r, spec{http.MethodPost, "/authorizations/{authorizationId}/complete", "completeAgentVaultOauthAuthorization", route.WriteLimit, jwtAuth, true})
	register[authorizationReq](r, spec{http.MethodGet, "/authorizations/{authorizationId}", "getAgentVaultOauthAuthorization", route.ReadLimit, jwtAuth, true})
}

// RegisterMcp is mounted at /api/v1/agent-vault/mcp: the MCP endpoint consent routes and the MCP OAuth authorize.
func RegisterMcp(r *route.Router) {
	register[route.Empty](r, spec{http.MethodGet, "/authorization-requests", "getAgentVaultMcpAuthorizationRequest", route.ReadLimit, jwtAuth, true})
	register[route.Empty](r, spec{http.MethodPost, "/authorizations", "createAgentVaultMcpAuthorization", route.AuthLimit, jwtAuth, true})
	register[route.Empty](r, spec{http.MethodPost, "/authorizations/deny", "denyAgentVaultMcpAuthorization", route.AuthLimit, jwtAuth, true})
	register[route.Empty](r, spec{http.MethodGet, "/oauth/authorize", "authorizeAgentVaultMcp", route.AuthLimit, route.AuthSpec{}, true})
}

// RegisterRoot declares the routes that live outside /api/v1/agent-vault, by full path.
func RegisterRoot(r *route.Router) {
	register[route.Empty](r, spec{http.MethodGet, "/.well-known/oauth-authorization-server/api/v1/agent-vault/mcp/oauth",
		"getAgentVaultMcpOauthAuthorizationServerMetadata", ratelimit.PublicJwksLimit, route.AuthSpec{}, true})
	register[projectReq](r, spec{http.MethodGet, "/.well-known/oauth-protected-resource/api/agent-vault/projects/{projectId}/mcp",
		"getAgentVaultManagedMcpProtectedResourceMetadata", ratelimit.PublicJwksLimit, route.AuthSpec{}, true})
	for _, method := range []string{http.MethodGet, http.MethodPost, http.MethodDelete} {
		register[projectReq](r, spec{method, "/api/agent-vault/projects/{projectId}/mcp", "agentVaultManagedMcpEndpoint", route.NoLimit, route.AuthSpec{}, true})
	}
}
