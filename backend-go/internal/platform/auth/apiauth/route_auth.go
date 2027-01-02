package apiauth

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/google/uuid"

	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/requestid"
)

const (
	mcpEndpointPath              = "/api/mcp"
	oauthDelegationFull          = "full"
	managedMcpGatewayPathPrefix  = "/api/agent-vault/projects/"
	managedMcpGatewayPathSuffix  = "/mcp"
	scimErrorSchema              = "urn:ietf:params:scim:api:messages:2.0:Error"
	defaultAccessDeniedMessage   = "You are not allowed to access this resource"
	apiKeyUnsupportedMessage     = "API key authentication is not supported anymore. Please switch to identity authentication."
	removedAgentSentinelMessage  = "This token was issued for the removed Agent Sentinel (MCP) product and is no longer accepted"
	otherResourceServerMessage   = "This token was issued for another server and can't be used with the Infisical API."
	mcpOnlyTokenMessage          = "This token was issued for the Infisical MCP server and can only be used there."
	tokenExpiredMessage          = "Your token has expired. Please re-authenticate."
	tokenMalformedMessage        = "The provided access token is malformed. Please use a valid token or generate a new one and try again."
	tokenInvalidAlgorithmMessage = "The access token is signed with an invalid algorithm. Please provide a valid token and try again."
)

// ServiceTokenUsageRecorder records that a service token was just used
// (accessTokenQueue.updateServiceTokenStatus).
type ServiceTokenUsageRecorder interface {
	UpdateServiceTokenStatus(ctx context.Context, serviceTokenID string) error
}

func (a *ApiAuthenticator) SetServiceTokenUsageRecorder(recorder ServiceTokenUsageRecorder) {
	a.serviceTokenUsage = recorder
}

func (a *ApiAuthenticator) SetResourceTokenStore(store ResourceTokenStore) {
	a.resourceTokens = store
}

// SetCloudRegion picks the advice an invalid-signature response gives; see
// InvalidSignatureMessage.
func (a *ApiAuthenticator) SetCloudRegion(isInfisicalCloud bool, internalRegion string) {
	a.invalidSignatureMsg = InvalidSignatureMessage(isInfisicalCloud, internalRegion)
}

// InvalidSignatureMessage ports invalid-signature-message.ts. A token signed
// with another key is most often one from the other Infisical Cloud region;
// self-hosted instances get no region advice.
func InvalidSignatureMessage(isInfisicalCloud bool, internalRegion string) string {
	const base = "The access token's signature could not be verified. It may have been issued by a different Infisical instance"
	const usURL, euURL = "https://app.infisical.com", "https://eu.infisical.com"
	if !isInfisicalCloud {
		return base + "."
	}
	switch internalRegion {
	case "us":
		return base + ": this is US Cloud (" + usURL + "); if your organization is on EU Cloud, use " + euURL + "."
	case "eu":
		return base + ": this is EU Cloud (" + euURL + "); if your organization is on US Cloud, use " + usURL + "."
	}
	return base + ": if your organization is on Infisical Cloud, use the region that issued it (US: " + usURL + ", EU: " + euURL + ")."
}

// scimAuthError is written in the SCIM error shape rather than the API one.
type scimAuthError struct {
	status int
	detail string
}

func (e *scimAuthError) Error() string { return e.detail }

// RouteAuth ports inject-identity.ts, verify-auth.ts, inject-assume-privilege.ts
// and the auth-method check of inject-actor-context.ts for one route:
// authenticate whatever credential the request carries, then require that its
// mode is one the route lists and, for user tokens, that it is scoped to an
// organization unless allowNoOrg is set.
func (a *ApiAuthenticator) RouteAuth(modes []auth.AuthMode, allowNoOrg bool) func(http.Handler) http.Handler {
	return a.RouteAuthWithChecks(modes, allowNoOrg, ActorChecks{})
}

// RouteAuthWithChecks is RouteAuth for a route that switches off one of the
// checks every authenticated request otherwise passes.
func (a *ApiAuthenticator) RouteAuthWithChecks(modes []auth.AuthMode, allowNoOrg bool, checks ActorChecks) func(http.Handler) http.Handler {
	allowed := make(map[auth.AuthMode]bool, len(modes))
	for _, mode := range modes {
		allowed[mode] = true
	}

	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			userAgent := r.Header.Get("User-Agent")
			httpInfo := &auth.HTTPInfo{
				IPAddress:     getRealIP(r),
				UserAgent:     userAgent,
				UserAgentType: auditlog.GetUserAgentType(userAgent),
			}
			ctx := auth.WithHTTPInfo(r.Context(), httpInfo)

			identity, err := a.Authenticate(ctx, r)
			if err == nil && identity != nil {
				err = a.checkActor(ctx, identity, checks)
			}
			if err == nil {
				err = verifyRouteAuth(identity, allowed, allowNoOrg, r.URL.RequestURI())
			}
			if err != nil {
				a.writeAuthError(w, r, err)
				return
			}

			identity.IPAddress = httpInfo.IPAddress
			identity.UserAgent = httpInfo.UserAgent
			identity.UserAgentType = httpInfo.UserAgentType
			ctx = auth.WithIdentity(ctx, identity)

			if identity.AuthMode == auth.AuthModeJWT && a.assumePrivilege != nil {
				ctx = injectAssumePrivilege(ctx, w, r, identity, a.assumePrivilege)
			}

			next.ServeHTTP(w, r.WithContext(ctx))
		})
	}
}

// verifyRouteAuth ports verifyAuth.
// url is the request target including the query string, as req.url is.
func verifyRouteAuth(identity *auth.Identity, allowed map[auth.AuthMode]bool, allowNoOrg bool, url string) error {
	if identity == nil {
		return errutil.Unauthorized("Token missing")
	}
	if !allowed[identity.AuthMode] {
		return errutil.Forbidden(defaultAccessDeniedMessage).WithName("Forbidden access to " + url)
	}
	isUserToken := identity.AuthMode == auth.AuthModeJWT || identity.AuthMode == auth.AuthModeOAuth
	if isUserToken && !allowNoOrg && identity.OrgID == uuid.Nil {
		return errutil.Unauthorized(defaultAccessDeniedMessage).WithName(url + " Unauthorized Access, no organization found in request")
	}
	return nil
}

func (a *ApiAuthenticator) writeAuthError(w http.ResponseWriter, r *http.Request, err error) {
	var scimErr *scimAuthError
	if errors.As(err, &scimErr) {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(scimErr.status)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"reqId":   requestid.FromContext(r.Context()),
			"schemas": []string{scimErrorSchema},
			"status":  scimErr.status,
			"detail":  scimErr.detail,
		})
		return
	}
	a.errorHandler.HandleError(w, r, http.StatusUnauthorized, err)
}

// SkipsAuthInjection reports the paths inject-identity.ts leaves
// unauthenticated because their routes check a credential of their own.
func SkipsAuthInjection(pathname string) bool {
	switch pathname {
	case "/api/v1/oauth/token",
		"/api/v1/relays/register-instance-relay",
		"/api/v3/gateways/token-auth/enroll",
		"/api/v2/relays/login",
		"/api/v1/relays/heartbeat-instance-relay",
		"/api/v1/agent-vault/session/skills",
		"/api/v1/agent-vault/session/services",
		"/api/v1/agent-vault/session/revoke",
		"/api/v1/agent-vault/session/proxy-ca-fingerprints":
		return true
	}
	switch {
	case strings.HasPrefix(pathname, "/.well-known/est"),
		strings.HasPrefix(pathname, "/api/v3/auth/") && !strings.HasPrefix(pathname, "/api/v3/auth/select-organization"),
		strings.Contains(pathname, "/scep/") && strings.Contains(pathname, "pkiclient.exe"),
		strings.HasPrefix(pathname, "/cep/applications/"),
		strings.HasPrefix(pathname, "/ces/applications/"),
		isManagedMcpGatewayPath(pathname),
		strings.HasPrefix(pathname, "/api/v1/workflow-integrations/microsoft-teams/message-endpoint"),
		strings.HasPrefix(pathname, "/api/v1/ssh/"),
		strings.HasPrefix(pathname, "/api/v1/ai/mcp/"):
		return true
	}
	return false
}

func isManagedMcpGatewayPath(pathname string) bool {
	path := strings.TrimSuffix(pathname, "/")
	if !strings.HasPrefix(path, managedMcpGatewayPathPrefix) || !strings.HasSuffix(path, managedMcpGatewayPathSuffix) {
		return false
	}
	if len(path) < len(managedMcpGatewayPathPrefix)+len(managedMcpGatewayPathSuffix) {
		return false
	}
	id := path[len(managedMcpGatewayPathPrefix) : len(path)-len(managedMcpGatewayPathSuffix)]
	return id != "" && !strings.Contains(id, "/")
}

// Authenticate ports the onRequest hook of inject-identity.ts. It returns
// (nil, nil) when the request carries no credential or targets a path that
// authenticates itself.
func (a *ApiAuthenticator) Authenticate(ctx context.Context, r *http.Request) (*auth.Identity, error) {
	if SkipsAuthInjection(r.URL.Path) {
		return nil, nil
	}
	if r.Header.Get("X-API-Key") != "" {
		return nil, errutil.BadRequest(apiKeyUnsupportedMessage)
	}
	header := r.Header.Get("Authorization")
	if header == "" {
		return nil, nil
	}
	// The scheme is not inspected: TS drops the first seven characters whatever they are.
	token := ""
	if len(header) > 7 {
		token = header[7:]
	}

	if strings.HasPrefix(token, "st.") {
		identity, err := a.ValidateServiceToken(ctx, token)
		if err != nil {
			return nil, err
		}
		if a.serviceTokenUsage != nil {
			if err := a.serviceTokenUsage.UpdateServiceTokenStatus(ctx, identity.ActorID.String()); err != nil {
				return nil, err
			}
		}
		return identity, nil
	}

	claims, err := parseJWT(token, a.authSecret)
	if err != nil {
		return nil, a.tokenError(err)
	}

	ipAddress := ""
	if info := auth.HTTPInfoFromContext(ctx); info != nil {
		ipAddress = info.IPAddress
	}

	switch claims.AuthTokenType {
	case auth.AuthTokenTypeAccessToken:
		return a.authenticateUserToken(ctx, claims, strings.TrimSuffix(r.URL.Path, "/"))
	case auth.AuthTokenTypeAPIKey:
		return nil, errutil.BadRequest(apiKeyUnsupportedMessage)
	case auth.AuthTokenTypeIdentityAccessToken:
		return a.validateIdentityTokenClaims(ctx, claims.ToIdentityClaims(), ipAddress)
	case auth.AuthTokenTypeSCIMToken:
		return a.authenticateScimToken(ctx, claims)
	case auth.AuthTokenTypeGatewayAccessToken:
		return a.authenticateGatewayToken(ctx, claims)
	case auth.AuthTokenTypeRelayAccessToken:
		return a.authenticateRelayToken(ctx, claims)
	case auth.AuthTokenTypeKmipServerAccessToken:
		return a.authenticateKmipServerToken(ctx, claims)
	case auth.AuthTokenTypeAgentVaultProxyAccessToken:
		return a.authenticateAgentVaultProxyToken(ctx, claims)
	default:
		return nil, nil
	}
}

// tokenError maps a JWT verification failure to the 403 TokenError the TS
// error handler sends for jsonwebtoken errors.
func (a *ApiAuthenticator) tokenError(err error) error {
	message := "invalid token"
	switch {
	case errors.Is(err, jwt.ErrTokenExpired):
		message = tokenExpiredMessage
	case errors.Is(err, jwt.ErrTokenSignatureInvalid) && !errors.Is(err, jwt.ErrTokenUnverifiable):
		message = a.invalidSignatureMsg
	case errors.Is(err, jwt.ErrTokenUnverifiable):
		message = tokenInvalidAlgorithmMessage
	case errors.Is(err, jwt.ErrTokenMalformed):
		message = tokenMalformedMessage
	case errors.Is(err, jwt.ErrTokenNotValidYet):
		message = "jwt not active"
	}
	return errutil.Forbidden("%s", message).WithName("TokenError").WithErr(err)
}

func (a *ApiAuthenticator) authenticateUserToken(ctx context.Context, claims *UnifiedJWTClaims, pathname string) (*auth.Identity, error) {
	if len(claims.MCP) > 0 {
		return nil, errutil.Unauthorized(removedAgentSentinelMessage)
	}
	if claims.OAuthResourceKind != "" {
		return nil, errutil.Unauthorized(otherResourceServerMessage)
	}
	if claims.OAuthClientID == "" {
		return a.validateUserTokenClaims(ctx, claims.ToUserClaims())
	}

	if len(claims.Audience) > 0 && pathname != mcpEndpointPath {
		return nil, errutil.Unauthorized(mcpOnlyTokenMessage)
	}
	identity, err := a.validateUserTokenClaims(ctx, claims.ToUserClaims())
	if err != nil {
		return nil, err
	}
	identity.AuthMode = auth.AuthModeOAuth
	identity.OAuthClientID = claims.OAuthClientID
	if claims.Delegation != oauthDelegationFull {
		identity.OAuthScopes = claims.Scopes
		if identity.OAuthScopes == nil {
			identity.OAuthScopes = []string{}
		}
	}
	return identity, nil
}

func (a *ApiAuthenticator) authenticateScimToken(ctx context.Context, claims *UnifiedJWTClaims) (*auth.Identity, error) {
	token, err := a.resourceTokens.FindScimToken(ctx, claims.ScimTokenID)
	if err != nil {
		return nil, err
	}
	if token == nil {
		return nil, errutil.Unauthorized(defaultAccessDeniedMessage)
	}
	if token.IsExpired(time.Now()) {
		return nil, &scimAuthError{status: http.StatusUnauthorized, detail: "The access token expired"}
	}
	// SCIM is never scoped to a sub-organization.
	return resourceIdentity(auth.AuthModeSCIMToken, auth.ActorTypeSCIMClient, token.ID, token.OrgID, 0), nil
}

func (a *ApiAuthenticator) authenticateGatewayToken(ctx context.Context, claims *UnifiedJWTClaims) (*auth.Identity, error) {
	gateway, err := a.resourceTokens.FindGateway(ctx, claims.GatewayID)
	if err != nil {
		return nil, err
	}
	if gateway == nil {
		return nil, errutil.NotFound("Gateway %s not found", claims.GatewayID)
	}
	if gateway.TokenVersion != claims.TokenVersion {
		return nil, errutil.Unauthorized("Gateway token has been revoked")
	}
	return resourceIdentity(auth.AuthModeGatewayAccessToken, auth.ActorTypeGateway, claims.GatewayID, claims.OrgID.String(), claims.TokenVersion), nil
}

func (a *ApiAuthenticator) authenticateRelayToken(ctx context.Context, claims *UnifiedJWTClaims) (*auth.Identity, error) {
	relay, err := a.resourceTokens.FindRelay(ctx, claims.RelayID)
	if err != nil {
		return nil, err
	}
	if relay == nil {
		return nil, errutil.NotFound("Relay with ID %s not found", claims.RelayID)
	}
	if relay.TokenVersion != claims.TokenVersion {
		return nil, errutil.Unauthorized("Relay token has been revoked")
	}
	if relay.OrgID != claims.OrgID.String() {
		return nil, errutil.Unauthorized("Relay token org mismatch")
	}
	return resourceIdentity(auth.AuthModeRelayAccessToken, auth.ActorTypeRelay, claims.RelayID, claims.OrgID.String(), claims.TokenVersion), nil
}

func (a *ApiAuthenticator) authenticateKmipServerToken(ctx context.Context, claims *UnifiedJWTClaims) (*auth.Identity, error) {
	server, err := a.resourceTokens.FindKmipServer(ctx, claims.KmipServerID, claims.OrgID.String())
	if err != nil {
		return nil, err
	}
	if server == nil {
		return nil, errutil.NotFound("KMIP server %s not found", claims.KmipServerID)
	}
	if server.TokenVersion != claims.TokenVersion {
		return nil, errutil.Unauthorized("KMIP server token has been revoked")
	}
	return resourceIdentity(auth.AuthModeKmipServerAccessToken, auth.ActorTypeKmipServer, claims.KmipServerID, claims.OrgID.String(), claims.TokenVersion), nil
}

func (a *ApiAuthenticator) authenticateAgentVaultProxyToken(ctx context.Context, claims *UnifiedJWTClaims) (*auth.Identity, error) {
	proxy, err := a.resourceTokens.FindAgentVaultProxy(ctx, claims.AgentVaultProxyID)
	if err != nil {
		return nil, err
	}
	// The tokenVersion check is the only kill switch for an issued proxy token.
	if proxy == nil || proxy.TokenVersion != claims.TokenVersion {
		return nil, errutil.Unauthorized("This Agent Vault token has been revoked").WithName("ProxyTokenRejected")
	}
	if proxy.OrgID != claims.OrgID.String() {
		return nil, errutil.Unauthorized("Agent Vault proxy token org mismatch").WithName("ProxyTokenRejected")
	}
	return resourceIdentity(auth.AuthModeAgentVaultProxyAccessToken, auth.ActorTypeAgentVaultProxy, claims.AgentVaultProxyID, claims.OrgID.String(), claims.TokenVersion), nil
}

// resourceIdentity builds the actor for a token bound to one organization:
// the root and parent organization are that same organization.
func resourceIdentity(mode auth.AuthMode, actor auth.ActorType, id, orgID string, tokenVersion int) *auth.Identity {
	actorID := uuidOrNil(id)
	org := uuidOrNil(orgID)
	return &auth.Identity{
		AuthMode: mode, Actor: actor, ActorID: actorID,
		OrgID: org, RootOrgID: org, ParentOrgID: org,
		TokenVersion: tokenVersion,
	}
}

// uuidOrNil parses an ID read from a database row; a row whose ID is not a
// UUID yields the nil UUID rather than failing the request.
func uuidOrNil(s string) uuid.UUID {
	id, err := uuid.Parse(s)
	if err != nil {
		return uuid.Nil
	}
	return id
}
