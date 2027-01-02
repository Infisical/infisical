package ratelimit

import (
	"context"
	"net/http"
	"strings"
	"time"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/reqctx"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// AgentVaultAccessTokenHeader marks a call an MCP gateway makes for an app.
const AgentVaultAccessTokenHeader = "X-Infisical-Agent-Vault-Access-Token"

// Bucket is one entry of rateLimiter.ts.
type Bucket struct {
	Window time.Duration
	// Max is the number of requests allowed per window.
	Max func(r *http.Request, limits Limits) int
	// Key identifies the caller. Nil means the client IP.
	Key func(r *http.Request) string
}

func fixed(limit int) func(*http.Request, Limits) int {
	return func(*http.Request, Limits) int { return limit }
}

func clientIP(r *http.Request) string { return reqctx.ClientIP(r.Context()) }

// actorKey counts per authenticated actor, falling back to the client IP.
func actorKey(prefix string) func(*http.Request) string {
	return func(r *http.Request) string {
		identity, err := auth.IdentityFromContext(r.Context())
		if err != nil {
			return clientIP(r)
		}
		return prefix + ":" + identity.ActorID.String()
	}
}

type agentVaultProxyKey struct{}

// WithAgentVaultProxyID records the authenticated Agent Vault proxy, which the
// Agent Vault buckets count by instead of the client IP.
func WithAgentVaultProxyID(ctx context.Context, proxyID string) context.Context {
	return context.WithValue(ctx, agentVaultProxyKey{}, proxyID)
}

func agentVaultKey(name string) func(*http.Request) string {
	return func(r *http.Request) string {
		if proxyID, ok := r.Context().Value(agentVaultProxyKey{}).(string); ok && proxyID != "" {
			return "agent-vault-" + name + ":" + proxyID
		}
		return clientIP(r)
	}
}

// withAgentVaultMcpEndpoint gives calls an MCP gateway makes for apps a bucket of their own per gateway.
func withAgentVaultMcpEndpoint(base Bucket, name string, mcpMax int) Bucket {
	isMcpEndpointCall := func(r *http.Request) bool { return r.Header.Get(AgentVaultAccessTokenHeader) != "" }
	mcpKey := agentVaultKey("mcp-" + name)
	return Bucket{
		Window: base.Window,
		Max: func(r *http.Request, limits Limits) int {
			if isMcpEndpointCall(r) {
				return mcpMax
			}
			return base.Max(r, limits)
		},
		Key: func(r *http.Request) string {
			if isMcpEndpointCall(r) {
				return mcpKey(r)
			}
			return base.Key(r)
		},
	}
}

func bearerTokenOrIP(r *http.Request) string {
	if parts := strings.Split(r.Header.Get("Authorization"), " "); len(parts) > 1 && parts[1] != "" {
		return parts[1]
	}
	return clientIP(r)
}

// Bucket names beyond the plan-driven ones declared in package route.
const (
	IdentityLoginLimit           route.RateLimit = "identityLogin"
	BulkWriteLimit               route.RateLimit = "bulkWrite"
	OcspLimit                    route.RateLimit = "ocsp"
	MicrosoftAutoenrollmentLimit route.RateLimit = "microsoftAutoenrollment"
	ExternalInboundCallbackLimit route.RateLimit = "externalInboundCallback"
	SlackInteractionLimit        route.RateLimit = "slackInteraction"
	PublicJwksLimit              route.RateLimit = "publicJwks"
	GatewayMetricsReportLimit    route.RateLimit = "gatewayMetricsReport"
	// ResourceLoginLimit is the unauthenticated gateway and relay login limit (loginRateLimit in
	// gateway-v3-router.ts and relay-login-router.ts).
	ResourceLoginLimit                       route.RateLimit = "resourceLogin"
	AgentVaultResolveLimit                   route.RateLimit = "agentVaultResolve"
	AgentVaultCredentialRefreshLimit         route.RateLimit = "agentVaultCredentialRefresh"
	AgentVaultResolveSelectorLimit           route.RateLimit = "agentVaultResolveSelector"
	AgentVaultCredentialRefreshSelectorLimit route.RateLimit = "agentVaultCredentialRefreshSelector"
	AgentVaultSessionLogChunkLimit           route.RateLimit = "agentVaultSessionLogChunk"
	AgentVaultBootstrapLimit                 route.RateLimit = "agentVaultBootstrap"
	AgentVaultUsageLimit                     route.RateLimit = "agentVaultUsage"
	AgentVaultHeartbeatLimit                 route.RateLimit = "agentVaultHeartbeat"
	McpLimit                                 route.RateLimit = "mcp"
	PamDeviceCheckLimit                      route.RateLimit = "pamDeviceCheck"
	PublicSecretShareCreationLimit           route.RateLimit = "publicSecretShareCreation"
	UserEngagementLimit                      route.RateLimit = "userEngagement"
	InvalidateCacheLimit                     route.RateLimit = "invalidateCache"
	AuditLogCountLimit                       route.RateLimit = "auditLogCount"
	AuditLogExportLimit                      route.RateLimit = "auditLogExport"
	AiPromptLimit                            route.RateLimit = "aiPrompt"
	RequestAccessLimit                       route.RateLimit = "requestAccess"
	SmtpLimit                                route.RateLimit = "smtp"
	KmipServerLoginLimit                     route.RateLimit = "kmipServerLogin"
	// IacJobProgressLimit is jobProgressLimit in iac-executor-router.ts: a running job reports about once a second.
	IacJobProgressLimit route.RateLimit = "iacJobProgress"
)

const minute = time.Minute

var (
	agentVaultResolve           = Bucket{Window: minute, Max: fixed(4200), Key: agentVaultKey("resolve")}
	agentVaultCredentialRefresh = Bucket{Window: minute, Max: fixed(600), Key: agentVaultKey("credential-refresh")}
)

// Buckets maps every bucket name to its definition.
var Buckets = map[route.RateLimit]Bucket{
	route.ReadLimit:    {Window: minute, Max: func(_ *http.Request, l Limits) int { return l.Read }},
	route.WriteLimit:   {Window: minute, Max: func(_ *http.Request, l Limits) int { return l.Write }},
	route.SecretsLimit: {Window: minute, Max: func(_ *http.Request, l Limits) int { return l.Secrets }},
	route.AuthLimit:    {Window: minute, Max: func(_ *http.Request, l Limits) int { return l.Auth }},
	route.MfaLimit: {
		Window: minute, Max: func(_ *http.Request, l Limits) int { return l.Mfa }, Key: bearerTokenOrIP,
	},
	route.PublicEndpointLimit:   {Window: minute, Max: func(_ *http.Request, l Limits) int { return l.PublicEndpoint }},
	route.InviteUserLimit:       {Window: minute, Max: func(_ *http.Request, l Limits) int { return l.InviteUser }},
	route.IdentityCreationLimit: {Window: minute, Max: func(_ *http.Request, l Limits) int { return l.IdentityCreation }},
	route.ProjectCreationLimit:  {Window: minute, Max: func(_ *http.Request, l Limits) int { return l.ProjectCreation }},

	IdentityLoginLimit:           {Window: minute, Max: fixed(1000)},
	BulkWriteLimit:               {Window: minute, Max: fixed(20)},
	OcspLimit:                    {Window: minute, Max: fixed(600)},
	MicrosoftAutoenrollmentLimit: {Window: minute, Max: fixed(600)},
	ExternalInboundCallbackLimit: {Window: minute, Max: fixed(60)},
	SlackInteractionLimit:        {Window: minute, Max: fixed(1200)},
	PublicJwksLimit:              {Window: minute, Max: fixed(600)},
	GatewayMetricsReportLimit:    {Window: minute, Max: fixed(10), Key: actorKey("gateway-metrics")},
	ResourceLoginLimit:           {Window: minute, Max: fixed(10)},

	AgentVaultResolveLimit:                   agentVaultResolve,
	AgentVaultCredentialRefreshLimit:         agentVaultCredentialRefresh,
	AgentVaultResolveSelectorLimit:           withAgentVaultMcpEndpoint(agentVaultResolve, "resolve", 4200),
	AgentVaultCredentialRefreshSelectorLimit: withAgentVaultMcpEndpoint(agentVaultCredentialRefresh, "credential-refresh", 600),
	AgentVaultSessionLogChunkLimit:           {Window: minute, Max: fixed(600), Key: agentVaultKey("session-log")},
	AgentVaultBootstrapLimit: {
		Window: minute, Max: func(_ *http.Request, l Limits) int { return l.Write }, Key: agentVaultKey("bootstrap"),
	},
	AgentVaultUsageLimit:     {Window: minute, Max: fixed(120), Key: agentVaultKey("usage")},
	AgentVaultHeartbeatLimit: {Window: minute, Max: fixed(30), Key: agentVaultKey("heartbeat")},

	McpLimit: {
		Window: minute, Max: func(_ *http.Request, l Limits) int { return l.Secrets }, Key: actorKey("mcp"),
	},
	PamDeviceCheckLimit:            {Window: minute, Max: fixed(10), Key: actorKey("pam-device-check")},
	PublicSecretShareCreationLimit: {Window: minute, Max: fixed(5)},
	UserEngagementLimit:            {Window: minute, Max: fixed(5)},
	InvalidateCacheLimit:           {Window: minute, Max: fixed(2)},
	AuditLogCountLimit:             {Window: minute, Max: fixed(10)},
	AuditLogExportLimit:            {Window: minute, Max: fixed(5)},
	AiPromptLimit:                  {Window: minute, Max: fixed(20)},
	RequestAccessLimit:             {Window: minute, Max: fixed(10)},
	SmtpLimit:                      {Window: 40 * time.Second, Max: fixed(2)},
	IacJobProgressLimit:            {Window: minute, Max: fixed(3000)},
	KmipServerLoginLimit:           {Window: minute, Max: fixed(10)},
}
