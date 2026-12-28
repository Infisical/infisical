import RE2 from "re2";
import { z } from "zod";

import {
  MAX_OAUTH_SCOPE_LENGTH,
  OAUTH_SCOPE_TOKEN_PATTERN
} from "@app/ee/services/agent-vault-oauth/agent-vault-oauth-discovery-fns";
import {
  proxyUsageEvent,
  resolvedMcpSessionActiveEvent
} from "@app/ee/services/agent-vault-proxy/agent-vault-mcp-usage-telemetry";
import { getChunkDecisionProperties } from "@app/ee/services/agent-vault-session-log/agent-vault-session-log-fns";
import {
  AgentVaultSessionLogChunkCreateResponseSchema,
  AgentVaultSessionLogChunkCreateSchema
} from "@app/ee/services/agent-vault-session-log/agent-vault-session-log-schemas";
import { AGENT_VAULT_SESSION_TOKEN_PREFIX } from "@app/ee/services/agent-vault-session/agent-vault-session-fns";
import {
  AgentVaultCredentialType,
  AgentVaultMcpTransport,
  AgentVaultMemberType,
  AgentVaultOauthStatus,
  AgentVaultProxyType,
  AgentVaultServiceType,
  AgentVaultSessionSource,
  AgentVaultTrafficPolicy
} from "@app/ee/services/agent-vault/agent-vault-enums";
import {
  AGENT_VAULT_PROXY_CAPABILITY_RESPONSE_MASKING,
  agentVaultResolvedResponseMaskingSchema
} from "@app/ee/services/agent-vault/agent-vault-response-masking-schemas";
import { AGENT_VAULT } from "@app/lib/api-docs";
import { ApiDocsTags } from "@app/lib/api-docs/constants";
import { AuthMode } from "@app/lib/auth/actor-types";
import { BadRequestError, UnauthorizedError } from "@app/lib/errors";
import {
  AGENT_VAULT_ACCESS_TOKEN_HEADER,
  agentVaultBootstrapLimit,
  agentVaultCredentialRefreshSelectorLimit,
  agentVaultHeartbeatLimit,
  agentVaultResolveSelectorLimit,
  agentVaultSessionLogChunkLimit,
  agentVaultUsageLimit
} from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";
import { PostHogEventTypes } from "@app/services/telemetry/telemetry-types";

import { AgentVaultHostPatternSchema } from "./agent-vault-schemas";

const ProxyConfigSchema = z.object({
  // Proxies still get the old name: a released CLI lets every host through under a value it doesn't know.
  trafficPolicy: z
    .enum([AgentVaultTrafficPolicy.AnyHost, AgentVaultTrafficPolicy.BundleHosts])
    .describe(AGENT_VAULT.PROXY.trafficPolicyProxy),
  allowedHosts: z.string().nullable().describe(AGENT_VAULT.PROXY.allowedHosts),
  pollInterval: z.number().describe(AGENT_VAULT.PROXY.pollInterval),
  // Set only for an MCP gateway. A proxy that predates MCP gateways ignores it.
  mcp: z
    .object({
      publicUrl: z.string(),
      authorizationServer: z.string()
    })
    .nullable()
    .describe(AGENT_VAULT.PROXY.mcpConfig)
});

const RootCaSchema = z
  .object({
    certificate: z.string().describe(AGENT_VAULT.PROXY.rootCaCertificatePem),
    privateKey: z.string().describe(AGENT_VAULT.PROXY.rootCaPrivateKey)
  })
  .describe(AGENT_VAULT.PROXY.rootCa);

const SESSION_HEADER = "x-infisical-agent-session";

// Resolve, credential refresh and missing scopes name the session either way: a proxy by its agv_ token, an MCP gateway
// by the access token an app signed in for. Each is refused from the other kind with a 403 AgentVaultProxyTypeMismatch.
const SessionSelectorHeaderSchema = z
  .object({
    [SESSION_HEADER]: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .startsWith(AGENT_VAULT_SESSION_TOKEN_PREFIX)
      .optional()
      .describe(AGENT_VAULT.PROXY.sessionToken),
    [AGENT_VAULT_ACCESS_TOKEN_HEADER]: z
      .string()
      .trim()
      .min(1)
      .max(8192)
      .refine(
        (token) => !token.startsWith(AGENT_VAULT_SESSION_TOKEN_PREFIX),
        `Send a session token in the ${SESSION_HEADER} header`
      )
      .optional()
      .describe(AGENT_VAULT.PROXY.accessToken)
  })
  .passthrough();

const sessionSelectorOf = (headers: z.infer<typeof SessionSelectorHeaderSchema>) => {
  const sessionToken = headers[SESSION_HEADER];
  const accessToken = headers[AGENT_VAULT_ACCESS_TOKEN_HEADER];
  if (Boolean(sessionToken) === Boolean(accessToken)) {
    throw new BadRequestError({
      message: `Send exactly one of the ${SESSION_HEADER} and ${AGENT_VAULT_ACCESS_TOKEN_HEADER} headers.`
    });
  }
  return { sessionToken, accessToken };
};

// `source` and `expiresAt` are only on an OAuth credential. A proxy that predates them injects it as any bearer.
const ResolvedBearerCredentialSchema = z
  .object({
    type: z.literal(AgentVaultCredentialType.Bearer).describe(AGENT_VAULT.CREDENTIAL_REFRESH.credentialType),
    headerName: z.string().describe(AGENT_VAULT.SERVICE.headerName),
    headerPrefix: z.string().describe(AGENT_VAULT.SERVICE.headerPrefix),
    value: z.string().describe(AGENT_VAULT.CREDENTIAL_REFRESH.value),
    source: z.literal(AgentVaultCredentialType.OAuth).optional().describe(AGENT_VAULT.CREDENTIAL_REFRESH.source),
    expiresAt: z.string().nullable().optional().describe(AGENT_VAULT.SERVICE.oauthExpiresAt)
  })
  .describe(JSON.stringify({ title: "Bearer" }));

const RejectedTokenHashSchema = z
  .string()
  .length(64)
  .regex(new RE2(/^[0-9a-fA-F]{64}$/), "Must be the hex sha256 of the rejected access token");

export const registerAgentVaultProxyAgentRouter = async (server: FastifyZodProvider) => {
  // POST, not GET: a proxy serving its own certificate authority reports it here, and that is recorded.
  server.route({
    method: "POST",
    url: "/bootstrap",
    config: { rateLimit: agentVaultBootstrapLimit },
    schema: {
      hide: true,
      operationId: "bootstrapAgentVaultProxy",
      description:
        "Start a proxy or MCP gateway: returns its identity, type, settings and, for a proxy that doesn't serve its own, the certificate authority",
      tags: [ApiDocsTags.AgentVaultProxies],
      body: z.object({
        servedCaCertificate: z
          .string()
          .trim()
          .min(1)
          .max(16384)
          .optional()
          .describe(AGENT_VAULT.PROXY.servedCaCertificate),
        type: z.nativeEnum(AgentVaultProxyType).optional().describe(AGENT_VAULT.PROXY.bootstrapType)
      }),
      response: {
        200: z.object({
          proxyId: z.string().uuid().describe(AGENT_VAULT.PROXY.proxyId),
          name: z.string().describe(AGENT_VAULT.PROXY.name),
          type: z.nativeEnum(AgentVaultProxyType).describe(AGENT_VAULT.PROXY.type),
          config: ProxyConfigSchema,
          rootCa: RootCaSchema.nullable().optional()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.AGENT_VAULT_PROXY_ACCESS_TOKEN]),
    handler: async (req) => {
      if (req.auth.authMode !== AuthMode.AGENT_VAULT_PROXY_ACCESS_TOKEN) {
        throw new UnauthorizedError({ message: "A proxy token is required" });
      }
      return server.services.agentVaultProxy.bootstrap({
        proxyId: req.actor.id,
        tokenVersion: req.auth.token.tokenVersion,
        servedCaCertificate: req.body.servedCaCertificate,
        type: req.body.type
      });
    }
  });

  server.route({
    method: "POST",
    url: "/usage",
    config: { rateLimit: agentVaultUsageLimit },
    schema: {
      hide: true,
      operationId: "reportAgentVaultProxyUsage",
      description: "Report how many requests a proxy brokered since its last report",
      tags: [ApiDocsTags.AgentVaultProxies],
      body: z.object({
        reportId: z.string().uuid().describe(AGENT_VAULT.USAGE.reportId),
        endedAt: z.coerce.date().describe(AGENT_VAULT.USAGE.endedAt),
        brokered: z.number().int().min(0).max(1_000_000).describe(AGENT_VAULT.USAGE.brokered)
      }),
      response: { 204: z.string().length(0) }
    },
    onRequest: verifyAuth([AuthMode.AGENT_VAULT_PROXY_ACCESS_TOKEN]),
    handler: async (req, res) => {
      if (req.auth.authMode !== AuthMode.AGENT_VAULT_PROXY_ACCESS_TOKEN) {
        throw new UnauthorizedError({ message: "A proxy token is required" });
      }
      const crossings = await server.services.agentVaultUsageService.recordProxyUsage({
        orgId: req.actor.orgId,
        ...req.body
      });
      // Not awaited: the proxy's report is recorded either way, and a notice must never slow or fail it.
      void server.services.agentVaultFreeUsageNotice.notify(crossings);
      // Product analytics, never awaited either. The proxy's type is read only for a report that counted something.
      if (req.body.brokered > 0)
        void (async () => {
          const proxy = await server.services.agentVaultProxy.getProxyForAuth(req.actor.id);
          const event =
            proxy &&
            proxyUsageEvent({
              proxyId: req.actor.id,
              proxyType: proxy.type,
              orgId: req.actor.orgId,
              reportId: req.body.reportId,
              brokered: req.body.brokered
            });
          if (event) await server.services.telemetry.sendPostHogEvents(event);
        })().catch(() => {});
      return res.status(204).send("");
    }
  });

  server.route({
    method: "POST",
    url: "/heartbeat",
    config: { rateLimit: agentVaultHeartbeatLimit },
    schema: {
      hide: true,
      operationId: "agentVaultProxyHeartbeat",
      description: "Report a proxy as alive and read back its settings",
      tags: [ApiDocsTags.AgentVaultProxies],
      response: { 200: z.object({ config: ProxyConfigSchema }) }
    },
    onRequest: verifyAuth([AuthMode.AGENT_VAULT_PROXY_ACCESS_TOKEN]),
    handler: async (req) => {
      if (req.auth.authMode !== AuthMode.AGENT_VAULT_PROXY_ACCESS_TOKEN) {
        throw new UnauthorizedError({ message: "A proxy token is required" });
      }
      return server.services.agentVaultProxy.heartbeat({
        proxyId: req.actor.id,
        tokenVersion: req.auth.token.tokenVersion
      });
    }
  });

  server.route({
    method: "POST",
    url: "/resolve",
    config: { rateLimit: agentVaultResolveSelectorLimit },
    schema: {
      hide: true,
      operationId: "resolveAgentVaultSession",
      description: "Resolve a session into the services and credentials the proxy should attach",
      tags: [ApiDocsTags.AgentVaultProxies],
      headers: SessionSelectorHeaderSchema,
      // Nullish, not optional: proxies predating session logs send no body, which arrives as null. They can't
      // record, so the handler counts them as already holding the key and never sends it.
      body: z
        .object({
          hasSessionLogKey: z.boolean().default(false).describe(AGENT_VAULT.SESSION_LOGS.hasSessionLogKey),
          // What the proxy enforces beyond what every released proxy does. Unknown values are ignored, so a newer
          // proxy can name ones this server doesn't know.
          capabilities: z.string().max(64).array().max(32).default([])
        })
        .nullish(),
      response: {
        200: z.object({
          sessionId: z.string().uuid(),
          expiresAt: z.date().nullable(),
          services: z
            .object({
              id: z.string().uuid(),
              name: z.string(),
              accessBundleName: z.string().nullable(),
              type: z.nativeEnum(AgentVaultServiceType).describe(AGENT_VAULT.SERVICE.type),
              // Null for a database or SSH service, so neither a new nor an old proxy matches HTTP traffic to it.
              hostPattern: z.string().nullable(),
              // Where a database or SSH service's server is. Null for HTTP and MCP services.
              native: z
                .object({
                  host: z.string(),
                  port: z.number(),
                  nativePort: z.number().nullable(),
                  database: z.string().nullable(),
                  tls: z.object({ enabled: z.boolean(), verify: z.boolean(), ca: z.string().nullable() }).nullable()
                })
                .nullable(),
              allowedMethods: z.string().array().nullable(),
              allowedPathPrefixes: z.string().array().nullable(),
              allowedTools: z.string().array().nullable(),
              credential: z.discriminatedUnion("type", [
                ResolvedBearerCredentialSchema,
                z
                  .object({
                    type: z.literal(AgentVaultCredentialType.Basic),
                    username: z.string(),
                    password: z.string()
                  })
                  .describe(JSON.stringify({ title: "Basic Auth" })),
                z
                  .object({ type: z.literal(AgentVaultCredentialType.Passthrough) })
                  .describe(JSON.stringify({ title: "Pass-through" })),
                z
                  .object({
                    type: z.literal(AgentVaultCredentialType.SshKey),
                    username: z.string(),
                    privateKey: z.string(),
                    certificate: z.string().optional()
                  })
                  .describe(JSON.stringify({ title: "SSH Key" }))
              ]),
              customHeaders: z.object({ name: z.string(), prefix: z.string(), value: z.string() }).array(),
              substitutions: z
                .object({ placeholder: z.string(), surfaces: z.string().array(), value: z.string() })
                .array(),
              personalValuesMissing: z.boolean(),
              // The OAuth variable a session's own service used was deleted. Always with personalValuesMissing, which
              // older proxies refuse on.
              credentialRemoved: z.boolean().optional(),
              // The OAuth variable the service sends isn't signed in. Always with personalValuesMissing, like
              // credentialRemoved.
              credentialNotConnected: z.boolean().optional(),
              // Proxies use it to tell the agent that a rejected credential is the member's own to fix.
              memberProvided: z.boolean(),
              // Presets arrive expanded into patterns, except card numbers. Null masks nothing.
              responseMasking: agentVaultResolvedResponseMaskingSchema.nullable(),
              // The stored rules couldn't be read, and the proxy refuses the service. Sent only to a proxy that announced
              // masking; any other proxy gets a masked service with no allowed methods.
              responseMaskingUnavailable: z.boolean().optional(),
              // The bundle the service came from. Null for a service sent with the session.
              accessBundleId: z.string().uuid().nullable(),
              // Where an MCP service's server is, for an MCP gateway. Null for every other type.
              mcp: z
                .object({ serverUrl: z.string(), transport: z.nativeEnum(AgentVaultMcpTransport) })
                .nullable()
                .optional(),
              // Asked before the requests its narrowing picks, or every request without one: each HTTP or MCP request,
              // or each database or SSH connection. Proxies from before narrowing read only url and secret and ask about
              // every request of the service, which checks more, never less.
              hook: z
                .object({
                  id: z.string().uuid(),
                  name: z.string(),
                  url: z.string(),
                  secret: z.string(),
                  methods: z.string().array().optional(),
                  paths: z.string().array().optional(),
                  tools: z.string().array().optional()
                })
                .nullable()
            })
            .array(),
          sessionLogs: z.object({
            enabled: z.boolean().describe(AGENT_VAULT.SESSION_LOGS.enabled),
            sessionKey: z.string().nullable().describe(AGENT_VAULT.SESSION_LOGS.proxySessionKey)
          }),
          session: z.object({
            source: z.nativeEnum(AgentVaultSessionSource),
            // The app an MCP session was signed in from, shown as its name and the client ID's host. key is the app
            // Infisical recognises it as, null when it recognises none.
            client: z
              .object({ id: z.string(), name: z.string(), host: z.string().nullable(), key: z.string().nullable() })
              .nullable(),
            label: z.string().nullable(),
            metadata: z.record(z.string(), z.string()),
            actor: z.object({
              type: z.enum([AgentVaultMemberType.User, AgentVaultMemberType.MachineIdentity]),
              id: z.string().uuid(),
              name: z.string(),
              email: z.string().nullable()
            }),
            onBehalfOf: z.object({ id: z.string().uuid(), name: z.string(), email: z.string().nullable() }).nullable()
          })
        })
      }
    },
    onRequest: verifyAuth([AuthMode.AGENT_VAULT_PROXY_ACCESS_TOKEN]),
    handler: async (req) => {
      // Deliberately unaudited: one row per poll per session is ~144k a day for a hundred sessions.
      const resolved = await server.services.agentVaultProxy.resolveSession({
        proxyId: req.actor.id,
        orgId: req.actor.orgId,
        ...sessionSelectorOf(req.headers),
        hasSessionLogKey: req.body ? req.body.hasSessionLogKey : true,
        supportsResponseMasking: Boolean(req.body?.capabilities.includes(AGENT_VAULT_PROXY_CAPABILITY_RESPONSE_MASKING))
      });
      const active = resolvedMcpSessionActiveEvent(resolved, req.actor.orgId);
      if (active) void server.services.telemetry.sendPostHogEvents(active).catch(() => {});
      return resolved;
    }
  });

  // An action sub-resource by choice: kept apart from resolve so it has its own rate limit.
  server.route({
    method: "POST",
    url: "/services/:serviceId/credential-refresh",
    config: { rateLimit: agentVaultCredentialRefreshSelectorLimit },
    schema: {
      hide: true,
      operationId: "refreshAgentVaultServiceCredential",
      description:
        "Get a new access token after the MCP server rejected the current one. Returns 409 if the service now points at a different server.",
      tags: [ApiDocsTags.AgentVaultProxies],
      headers: SessionSelectorHeaderSchema,
      params: z.object({ serviceId: z.string().uuid().describe(AGENT_VAULT.SERVICE.serviceId) }),
      body: z.object({
        hostPattern: AgentVaultHostPatternSchema.describe(AGENT_VAULT.CREDENTIAL_REFRESH.hostPattern),
        rejectedTokenHash: RejectedTokenHashSchema.describe(AGENT_VAULT.CREDENTIAL_REFRESH.rejectedTokenHash)
      }),
      response: {
        200: z.object({
          credential: ResolvedBearerCredentialSchema.describe(AGENT_VAULT.CREDENTIAL_REFRESH.credential),
          status: z.nativeEnum(AgentVaultOauthStatus).describe(AGENT_VAULT.SERVICE.oauthStatus)
        })
      }
    },
    onRequest: verifyAuth([AuthMode.AGENT_VAULT_PROXY_ACCESS_TOKEN]),
    handler: async (req) =>
      server.services.agentVaultProxy.refreshCredential({
        proxyId: req.actor.id,
        orgId: req.actor.orgId,
        ...sessionSelectorOf(req.headers),
        serviceId: req.params.serviceId,
        hostPattern: req.body.hostPattern,
        rejectedTokenHash: req.body.rejectedTokenHash
      })
  });

  server.route({
    method: "POST",
    url: "/services/:serviceId/missing-scopes",
    config: { rateLimit: agentVaultCredentialRefreshSelectorLimit },
    schema: {
      hide: true,
      operationId: "reportAgentVaultServiceMissingScopes",
      description:
        "Record the scopes an MCP server asked for in an insufficient_scope challenge, so the service shows it needs reauthorizing with them. The token is not refreshed. A report for a token that is no longer current changes nothing. A 409 means the service's host pattern no longer matches `hostPattern`.",
      tags: [ApiDocsTags.AgentVaultProxies],
      headers: SessionSelectorHeaderSchema,
      params: z.object({ serviceId: z.string().uuid().describe(AGENT_VAULT.SERVICE.serviceId) }),
      body: z.object({
        hostPattern: AgentVaultHostPatternSchema.describe(AGENT_VAULT.CREDENTIAL_REFRESH.hostPattern),
        rejectedTokenHash: RejectedTokenHashSchema.describe(AGENT_VAULT.CREDENTIAL_REFRESH.rejectedTokenHash),
        requiredScopes: z
          .string()
          .min(1)
          .max(MAX_OAUTH_SCOPE_LENGTH)
          .regex(
            OAUTH_SCOPE_TOKEN_PATTERN,
            "Each scope must be an OAuth scope token: printable ASCII with no spaces, quotes or backslashes"
          )
          .array()
          .min(1)
          .max(50)
          .describe(AGENT_VAULT.CREDENTIAL_REFRESH.requiredScopes)
      }),
      response: {
        204: z.string().length(0)
      }
    },
    onRequest: verifyAuth([AuthMode.AGENT_VAULT_PROXY_ACCESS_TOKEN]),
    handler: async (req, res) => {
      await server.services.agentVaultProxy.reportMissingScopes({
        proxyId: req.actor.id,
        orgId: req.actor.orgId,
        ...sessionSelectorOf(req.headers),
        serviceId: req.params.serviceId,
        hostPattern: req.body.hostPattern,
        rejectedTokenHash: req.body.rejectedTokenHash,
        requiredScopes: req.body.requiredScopes
      });
      return res.status(204).send("");
    }
  });

  server.route({
    method: "POST",
    url: "/sessions/:sessionId/logs/chunks",
    config: { rateLimit: agentVaultSessionLogChunkLimit },
    schema: {
      hide: true,
      operationId: "createAgentVaultSessionLogChunkUploadUrl",
      description:
        "Returns a presigned URL to upload an encrypted session log chunk to, and shows the chunk in the live view. If you send the same `chunkId` again, you get a new URL for the same object.",
      tags: [ApiDocsTags.AgentVaultSessionLogs],
      params: z.object({ sessionId: z.string().uuid().describe(AGENT_VAULT.SESSION.sessionId) }),
      body: AgentVaultSessionLogChunkCreateSchema,
      response: { 200: AgentVaultSessionLogChunkCreateResponseSchema }
    },
    onRequest: verifyAuth([AuthMode.AGENT_VAULT_PROXY_ACCESS_TOKEN]),
    handler: async (req) => {
      const { orgId, storageType, ...upload } = await server.services.agentVaultSessionLog.createChunkUploadUrl({
        proxyId: req.actor.id,
        sessionId: req.params.sessionId,
        chunk: req.body
      });

      void server.services.telemetry
        .sendPostHogEvents({
          event: PostHogEventTypes.AgentVaultSessionLogChunkAccepted,
          distinctId: `agent-vault-proxy-${req.actor.id}`,
          organizationId: orgId,
          properties: {
            orgId,
            storageType,
            bytes: req.body.ciphertextBytes,
            ...(req.body.recordCount !== undefined && { records: req.body.recordCount }),
            ...getChunkDecisionProperties(req.body)
          }
        })
        .catch(() => {});

      return upload;
    }
  });
};
