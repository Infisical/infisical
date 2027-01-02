import type { CreateRateLimitOptions, RateLimitOptions, RateLimitPluginOptions } from "@fastify/rate-limit";

import { getConfig } from "@app/lib/config/env";
import { buildRedisFromConfig } from "@app/lib/config/redis";
import { RateLimitError } from "@app/lib/errors";

export type RateLimitConfiguration = {
  readLimit: number;
  publicEndpointLimit: number;
  writeLimit: number;
  secretsLimit: number;
  authRateLimit: number;
  inviteUserRateLimit: number;
  mfaRateLimit: number;
  identityCreationLimit: number;
  projectCreationLimit: number;
  // Requests per minute across every authenticated route, counted per root organization; null means no ceiling.
  orgLimit: number | null;
};

// Requests without an org, and the limits the license server does not set per plan, use these.
// Read, write, secrets and org limits come from the org's plan (see inject-rate-limits.ts).
export const DEFAULT_RATE_LIMITS: Readonly<RateLimitConfiguration> = Object.freeze({
  readLimit: 120,
  publicEndpointLimit: 30,
  writeLimit: 200,
  secretsLimit: 80,
  authRateLimit: 60,
  inviteUserRateLimit: 30,
  mfaRateLimit: 20,
  identityCreationLimit: 30,
  projectCreationLimit: 30,
  orgLimit: null
});

export const globalRateLimiterCfg = (): RateLimitPluginOptions => {
  const appCfg = getConfig();
  const redis = appCfg.isRedisConfigured ? buildRedisFromConfig(appCfg, "rate-limiter") : null;

  return {
    errorResponseBuilder: (_, context) => {
      throw new RateLimitError({
        message: `Rate limit exceeded. Please try again in ${Math.ceil(context.ttl / 1000)} seconds`
      });
    },
    timeWindow: 60 * 1000,
    max: 600,
    redis,
    allowList: (req) => req.url === "/healthcheck" || req.url === "/api/status",
    keyGenerator: (req) => req.realIp
  };
};

type TRateLimitRequest = Parameters<NonNullable<RateLimitOptions["keyGenerator"]>>[0];

// Per caller within its org on routes that require auth; per IP otherwise. A public route keys on IP even when the
// request carries a token, or a caller could pick its own bucket by sending one.
export const actorOrIpKey =
  (bucket: string) =>
  (req: TRateLimitRequest): string => {
    const { actor } = req;
    return req.isAuthVerified && actor?.id ? `${bucket}:${actor.orgId ?? ""}:${actor.type}:${actor.id}` : req.realIp;
  };

// Applied in inject-rate-limits.ts to every authenticated request, on top of the route's own limit.
export const orgRateLimit: CreateRateLimitOptions = {
  timeWindow: 60 * 1000,
  max: (req) => req.rateLimits.orgLimit ?? 0,
  keyGenerator: (req) => `org:${req.actor.rootOrgId}`,
  skipOnError: true
};

// GET endpoints
export const readLimit: RateLimitOptions = {
  timeWindow: 60 * 1000,
  hook: "preValidation",
  max: (req) => req.rateLimits.readLimit,
  keyGenerator: actorOrIpKey("read")
};

// POST, PATCH, PUT, DELETE endpoints
export const writeLimit: RateLimitOptions = {
  timeWindow: 60 * 1000,
  hook: "preValidation",
  max: (req) => req.rateLimits.writeLimit,
  keyGenerator: actorOrIpKey("write")
};

// Machine identity logins carry no token, so this per-IP ceiling is the only limit before the route's
// server.identityLoginRateLimit preHandler looks up the identity's organization and applies its plan's write limit.
// It caps how many of those lookups one address can cause, and so also the highest limit a plan can give a login.
export const identityLoginLimit: RateLimitOptions = {
  timeWindow: 60 * 1000,
  hook: "preValidation",
  max: 1000,
  keyGenerator: (req) => req.realIp
};

// Each request to a bulk endpoint can carry up to 50 writes, so writeLimit would let one caller
// run thousands per minute.
export const bulkWriteLimit: RateLimitOptions = {
  timeWindow: 60 * 1000,
  hook: "preValidation",
  max: 20,
  keyGenerator: actorOrIpKey("bulk-write")
};

// OCSP is per-handshake traffic, so readLimit is the wrong budget: a mutual TLS fleet behind one NAT
// address would spend it on revocation checks alone and read the resulting tryLater as the responder
// being down. The endpoint is unauthenticated, so the IP is all there is to key on, and
// OCSP_MAX_CONCURRENT_SIGNATURES is what caps the expensive work; this only has to stop one address
// flooding us with cache hits.
export const ocspLimit: RateLimitOptions = {
  timeWindow: 60 * 1000,
  hook: "preValidation",
  max: 600,
  keyGenerator: (req) => req.realIp
};

export const microsoftAutoenrollmentLimit: RateLimitOptions = {
  timeWindow: 60 * 1000,
  hook: "preValidation",
  max: 600,
  keyGenerator: (req) => req.realIp
};

// For callbacks an external system sends us without an Infisical identity (delegated approvals), so
// the IP is all there is to key on. Each resource accepts a bounded number of callbacks before it is
// closed, so one integration never needs more than this per address.
export const externalInboundCallbackLimit: RateLimitOptions = {
  timeWindow: 60 * 1000,
  hook: "preValidation",
  max: 60,
  keyGenerator: (req) => req.realIp
};

// Slack sends every workspace's button clicks from the same addresses, so this is far above what one workspace needs.
export const slackInteractionLimit: RateLimitOptions = {
  timeWindow: 60 * 1000,
  hook: "preValidation",
  max: 1200,
  keyGenerator: (req) => req.realIp
};

// Cloud providers fetch the OIDC issuer's discovery document and JWKS from egress addresses shared by all of
// their tenants, so readLimit would let one org's token exchanges throttle another's. Responses are small and
// cacheable; this only has to stop one address flooding us.
// Verifiers fetch JWKS and OIDC discovery documents anonymously, so they are limited per IP
export const publicJwksLimit: RateLimitOptions = {
  timeWindow: 60 * 1000,
  hook: "preValidation",
  max: 600,
  keyGenerator: (req) => req.realIp
};

// Gateways report load every 10s (6/min each), so 10 leaves room for tick drift and a restart
// landing in the same window without leaving headroom for a flood. Keyed by the reporting gateway
// rather than by IP, because the write limiter's IP key is shared: ~100 gateways behind one NAT
// address would exhaust a 200/min quota on load reports alone, start getting 429s, and their
// entries would go stale.
export const gatewayMetricsReportLimit: RateLimitOptions = {
  timeWindow: 60 * 1000,
  hook: "preValidation",
  max: 10,
  keyGenerator: actorOrIpKey("gateway-metrics")
};

// The Agent Vault proxy routes key on the proxy the auth plugin authenticated (onRequest, before these preValidation
// limiters run), not on the source IP, so many proxies behind one NAT or tunnel do not share a bucket.
const agentVaultProxyKey = (req: TRateLimitRequest, name: string) => {
  const { auth } = req as { auth?: { agentVaultProxyId?: string } };
  return auth?.agentVaultProxyId ? `agent-vault-${name}:${auth.agentVaultProxyId}` : req.realIp;
};

// One resolve per live session per poll, so this covers 4,200 sessions at the default 60s poll and 700 at
// the 10s floor. Deliberate: a proxy serving that many agents is far past what we expect, and a runaway
// one blows through any budget. A throttled proxy reads a 429 as "Infisical unreachable" and drops its
// sessions after five polls, so raise this rather than the poll floor if a real deployment ever nears it.
export const agentVaultResolveLimit: RateLimitOptions = {
  timeWindow: 60 * 1000,
  hook: "preValidation",
  max: 4200,
  keyGenerator: (req) => agentVaultProxyKey(req, "resolve")
};

// The header an MCP gateway sends instead of a session token, naming the app's access token.
export const AGENT_VAULT_ACCESS_TOKEN_HEADER = "x-infisical-agent-vault-access-token";

// Calls an MCP gateway makes for apps get their own bucket per gateway, sized for them: anyone on the internet can make a
// gateway send tokens here. Requests with a session token keep the limiter they had.
const withAgentVaultMcpEndpointBucket = (base: RateLimitOptions, name: string, mcpMax: number): RateLimitOptions => {
  const isMcpEndpointCall = (req: TRateLimitRequest) => Boolean(req.headers[AGENT_VAULT_ACCESS_TOKEN_HEADER]);
  return {
    ...base,
    // The limiters wrapped here all have a fixed max.
    max: (req) => (isMcpEndpointCall(req) ? mcpMax : (base.max as number)),
    keyGenerator: (req) => {
      if (isMcpEndpointCall(req)) return agentVaultProxyKey(req, `mcp-${name}`);
      return base.keyGenerator ? base.keyGenerator(req) : req.realIp;
    }
  };
};

// Its own bucket, so a proxy retrying refreshes against a failing provider can't eat into resolve. A refresh
// follows an upstream 401 or 403, so steady traffic needs few; this leaves room for many sessions at once.
export const agentVaultCredentialRefreshLimit: RateLimitOptions = {
  timeWindow: 60 * 1000,
  hook: "preValidation",
  max: 600,
  keyGenerator: (req) => agentVaultProxyKey(req, "credential-refresh")
};

// One resolve per signed-in app per poll, the same budget as sessions, in a bucket of its own.
export const agentVaultResolveSelectorLimit = withAgentVaultMcpEndpointBucket(agentVaultResolveLimit, "resolve", 4200);

export const agentVaultCredentialRefreshSelectorLimit = withAgentVaultMcpEndpointBucket(
  agentVaultCredentialRefreshLimit,
  "credential-refresh",
  600
);

export const agentVaultSessionLogChunkLimit: RateLimitOptions = {
  timeWindow: 60 * 1000,
  hook: "preValidation",
  max: 600,
  keyGenerator: (req) => agentVaultProxyKey(req, "session-log")
};

// Called once per proxy start, and per-sandbox sidecars start often from egress addresses shared with other
// tenants, so this keys on the proxy rather than on the IP writeLimit uses.
export const agentVaultBootstrapLimit: RateLimitOptions = {
  timeWindow: 60 * 1000,
  hook: "preValidation",
  max: (req) => req.rateLimits.writeLimit,
  keyGenerator: (req) => agentVaultProxyKey(req, "bootstrap")
};

// One report a minute per proxy, plus room for a backlog it resends after Infisical was unreachable.
export const agentVaultUsageLimit: RateLimitOptions = {
  timeWindow: 60 * 1000,
  hook: "preValidation",
  max: 120,
  keyGenerator: (req) => agentVaultProxyKey(req, "usage")
};

export const agentVaultHeartbeatLimit: RateLimitOptions = {
  timeWindow: 60 * 1000,
  hook: "preValidation",
  max: 30,
  keyGenerator: (req) => agentVaultProxyKey(req, "heartbeat")
};

// special endpoints
export const secretsLimit: RateLimitOptions = {
  // secrets, folders, secret imports
  timeWindow: 60 * 1000,
  hook: "preValidation",
  max: (req) => req.rateLimits.secretsLimit,
  keyGenerator: actorOrIpKey("secrets")
};

// The secrets budget, counted per caller: claude.ai and ChatGPT call the MCP endpoint from a few shared addresses, so
// counting per IP would put all of their users in one bucket.
export const mcpLimit: RateLimitOptions = {
  timeWindow: 60 * 1000,
  hook: "preValidation",
  max: (req) => req.rateLimits.secretsLimit,
  keyGenerator: actorOrIpKey("mcp")
};

// Each PAM device check calls the org's endpoint security provider with its token; real use is a few per session
export const pamDeviceCheckLimit: RateLimitOptions = {
  timeWindow: 60 * 1000,
  hook: "preValidation",
  max: 10,
  keyGenerator: actorOrIpKey("pam-device-check")
};

export const authRateLimit: RateLimitOptions = {
  timeWindow: 60 * 1000,
  hook: "preValidation",
  max: (req) => req.rateLimits.authRateLimit,
  keyGenerator: (req) => req.realIp
};

export const inviteUserRateLimit: RateLimitOptions = {
  timeWindow: 60 * 1000,
  hook: "preValidation",
  max: (req) => req.rateLimits.inviteUserRateLimit,
  keyGenerator: actorOrIpKey("invite-user")
};

export const mfaRateLimit: RateLimitOptions = {
  timeWindow: 60 * 1000,
  hook: "preValidation",
  max: (req) => req.rateLimits.mfaRateLimit,
  // The MFA token is verified in the router's preValidation hook, before this route-level limiter runs. Keyed on its
  // user, not the token, because every password sign-in issues a new token and would reset the count.
  keyGenerator: (req) => {
    const { mfa } = req;
    return mfa?.userId ? `mfa:${mfa.userId}` : req.realIp;
  }
};

// Public endpoints to avoid brute force attacks
export const publicEndpointLimit: RateLimitOptions = {
  // Read Shared Secrets
  timeWindow: 60 * 1000,
  hook: "preValidation",
  max: (req) => req.rateLimits.publicEndpointLimit,
  keyGenerator: (req) => req.realIp
};

export const publicSecretShareCreationLimit: RateLimitOptions = {
  // Create Shared Secrets
  timeWindow: 60 * 1000,
  max: 5,
  keyGenerator: (req) => req.realIp
};

export const userEngagementLimit: RateLimitOptions = {
  timeWindow: 60 * 1000,
  max: 5,
  keyGenerator: (req) => req.realIp
};

export const invalidateCacheLimit: RateLimitOptions = {
  timeWindow: 60 * 1000,
  hook: "preValidation",
  max: 2,
  keyGenerator: actorOrIpKey("invalidate-cache")
};

export const auditLogCountLimit: RateLimitOptions = {
  timeWindow: 60 * 1000,
  hook: "preValidation",
  max: 10,
  keyGenerator: actorOrIpKey("audit-log-count")
};

export const auditLogExportLimit: RateLimitOptions = {
  timeWindow: 60 * 1000,
  hook: "preValidation",
  max: 5,
  keyGenerator: (req) => req.realIp
};

// Each request calls the organization's AI model, which bills the organization's own AI account
export const aiPromptLimit: RateLimitOptions = {
  timeWindow: 60 * 1000,
  hook: "preValidation",
  max: 20,
  keyGenerator: actorOrIpKey("ai-prompt")
};

// Makes spamming "request access" harder, preventing email DDoS
export const requestAccessLimit: RateLimitOptions = {
  timeWindow: 60 * 1000,
  hook: "preValidation",
  max: 10,
  keyGenerator: actorOrIpKey("request-access")
};

export const smtpRateLimit = ({
  keyGenerator = actorOrIpKey("smtp")
}: Pick<RateLimitOptions, "keyGenerator"> = {}): RateLimitOptions => ({
  timeWindow: 40 * 1000,
  hook: "preValidation",
  max: 2,
  keyGenerator
});

export const identityCreationLimit: RateLimitOptions = {
  timeWindow: 60 * 1000,
  hook: "preValidation",
  max: (req) => req.rateLimits.identityCreationLimit,
  keyGenerator: actorOrIpKey("identity-creation")
};

export const projectCreationLimit: RateLimitOptions = {
  timeWindow: 60 * 1000,
  hook: "preValidation",
  max: (req) => req.rateLimits.projectCreationLimit,
  keyGenerator: actorOrIpKey("project-creation")
};
