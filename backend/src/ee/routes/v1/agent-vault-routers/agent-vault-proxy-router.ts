import { z } from "zod";

import { AGENT_VAULT_MCP_PUBLIC_URL_MAX_LENGTH } from "@app/ee/services/agent-vault-mcp-endpoint/agent-vault-mcp-endpoint-fns";
import { AgentVaultTrafficPolicy } from "@app/ee/services/agent-vault/agent-vault-enums";
import { buildHostPatternSchema, parseHostPatterns } from "@app/ee/services/agent-vault/agent-vault-host-pattern-fns";
import { EventType } from "@app/ee/services/audit-log/audit-log-types";
import { AGENT_VAULT } from "@app/lib/api-docs";
import { ApiDocsTags } from "@app/lib/api-docs/constants";
import { AuthMode } from "@app/lib/auth/actor-types";
import { logger } from "@app/lib/logger";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { slugSchema } from "@app/server/lib/schemas";
import { emitAgentVaultTelemetry } from "@app/server/lib/telemetry";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";
import { PostHogEventTypes } from "@app/services/telemetry/telemetry-types";

import { actorContext, resolveRequestedProjectId } from "./agent-vault-router-fns";
import { AgentVaultDescriptionSchema, agentVaultListQuery, AgentVaultProjectIdSchema } from "./agent-vault-schemas";

const ProxyMemberViewSchema = z.object({
  id: z.string().uuid().describe(AGENT_VAULT.PROXY.proxyId),
  name: z.string().describe(AGENT_VAULT.PROXY.name),
  description: z.string().nullable().describe(AGENT_VAULT.PROXY.description),
  heartbeat: z.date().nullable().describe(AGENT_VAULT.PROXY.heartbeat),
  isHealthy: z.boolean().describe(AGENT_VAULT.PROXY.isHealthy),
  rootCaFingerprint: z.string().nullable().describe(AGENT_VAULT.PROXY.rootCaFingerprint),
  rootCaExpiresAt: z.date().nullable().describe(AGENT_VAULT.PROXY.rootCaExpiresAt),
  mcpEndpoint: z
    .object({ url: z.string().describe(AGENT_VAULT.PROXY.mcpEndpointUrl) })
    .nullable()
    .describe(AGENT_VAULT.PROXY.mcpEndpoint)
});

const ProxyAdminViewSchema = ProxyMemberViewSchema.extend({
  trafficPolicy: z
    .enum([AgentVaultTrafficPolicy.AnyHost, AgentVaultTrafficPolicy.ServiceHosts])
    .describe(AGENT_VAULT.PROXY.trafficPolicyRead),
  allowedHosts: z.string().nullable().describe(AGENT_VAULT.PROXY.allowedHosts),
  pollInterval: z.number().describe(AGENT_VAULT.PROXY.pollInterval),
  mcpEndpointEnabled: z.boolean().describe(AGENT_VAULT.PROXY.mcpEndpointEnabled),
  mcpPublicUrl: z.string().nullable().describe(AGENT_VAULT.PROXY.mcpPublicUrl),
  createdAt: z.date().describe(AGENT_VAULT.PROXY.createdAt)
}).describe(JSON.stringify({ title: "Admin view" }));

const ProxyWithTokenSchema = z.object({
  proxy: ProxyAdminViewSchema,
  proxyToken: z.string().describe(AGENT_VAULT.PROXY.proxyToken)
});

const ProxyDescriptionSchema = AgentVaultDescriptionSchema.describe(AGENT_VAULT.PROXY.description);

const ProxySettingsSchema = {
  trafficPolicy: z.nativeEnum(AgentVaultTrafficPolicy).describe(AGENT_VAULT.PROXY.trafficPolicy),
  allowedHosts: buildHostPatternSchema("host exception").nullable().describe(AGENT_VAULT.PROXY.allowedHosts),
  pollInterval: z.number().int().min(10).max(300).describe(AGENT_VAULT.PROXY.pollInterval),
  mcpEndpointEnabled: z.boolean().describe(AGENT_VAULT.PROXY.mcpEndpointEnabled),
  // Shape and length only; the service checks it is an https origin that isn't Infisical's own.
  mcpPublicUrl: z
    .string()
    .trim()
    .min(1)
    .max(AGENT_VAULT_MCP_PUBLIC_URL_MAX_LENGTH)
    .nullable()
    .describe(AGENT_VAULT.PROXY.mcpPublicUrl)
};

export const registerAgentVaultProxyRouter = async (server: FastifyZodProvider) => {
  server.route({
    method: "GET",
    url: "/",
    config: { rateLimit: readLimit },
    schema: {
      hide: false,
      operationId: "listAgentVaultProxies",
      description: "List the proxies in an Agent Vault project",
      tags: [ApiDocsTags.AgentVaultProxies],
      querystring: z.object({
        projectId: AgentVaultProjectIdSchema,
        orderBy: z.enum(["name", "createdAt"]).default("createdAt").describe(AGENT_VAULT.PROXY.orderBy),
        orderDirection: z.enum(["asc", "desc"]).default("desc").describe(AGENT_VAULT.PROXY.orderDirection),
        mcpEndpointEnabled: z
          .enum(["true", "false"])
          .optional()
          .transform((value) => (value === undefined ? undefined : value === "true"))
          .describe(AGENT_VAULT.PROXY.mcpEndpointEnabledFilter),
        ...agentVaultListQuery(AGENT_VAULT.PROXY)
      }),
      response: {
        200: z.object({
          proxies: z
            .union([ProxyAdminViewSchema, ProxyMemberViewSchema.describe(JSON.stringify({ title: "Member view" }))])
            .array(),
          totalCount: z.number()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const { projectId: requestedProjectId, ...query } = req.query;
      const projectId = await resolveRequestedProjectId(req, requestedProjectId, "query");
      return server.services.agentVaultProxy.listProxies({
        projectId,
        ctx: actorContext(req),
        ...query
      });
    }
  });

  server.route({
    method: "GET",
    url: "/:proxyId/ca",
    config: { rateLimit: readLimit },
    schema: {
      hide: false,
      operationId: "getAgentVaultProxyCa",
      description:
        "Get the certificate authority an Agent Vault proxy serves. Returns 409 when the proxy serves its own certificate authority, which Infisical does not hold.",
      tags: [ApiDocsTags.AgentVaultProxies],
      params: z.object({
        proxyId: z.string().uuid().describe(AGENT_VAULT.PROXY.proxyId)
      }),
      response: {
        200: z.object({
          ca: z
            .object({
              certificate: z.string().describe(AGENT_VAULT.PROXY.rootCaCertificatePem),
              fingerprint: z.string().describe(AGENT_VAULT.PROXY.rootCaFingerprint),
              expiresAt: z.date().describe(AGENT_VAULT.PROXY.rootCaExpiresAt)
            })
            .describe(AGENT_VAULT.PROXY.ca)
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const projectId = await server.services.agentVaultProjectResolver.resolveFromProxy(
        actorContext(req),
        req.params.proxyId
      );
      return server.services.agentVaultProxy.getProxyCa({
        projectId,
        ctx: actorContext(req),
        proxyId: req.params.proxyId
      });
    }
  });

  server.route({
    method: "POST",
    url: "/",
    config: { rateLimit: writeLimit },
    schema: {
      hide: false,
      operationId: "createAgentVaultProxy",
      description: "Register an Agent Vault proxy and issue its proxy token",
      tags: [ApiDocsTags.AgentVaultProxies],
      body: z.object({
        projectId: AgentVaultProjectIdSchema,
        name: slugSchema({ max: 64, field: "Name" }).describe(AGENT_VAULT.PROXY.name),
        description: ProxyDescriptionSchema.optional(),
        trafficPolicy: ProxySettingsSchema.trafficPolicy.default(AgentVaultTrafficPolicy.AnyHost),
        allowedHosts: ProxySettingsSchema.allowedHosts.default(null),
        pollInterval: ProxySettingsSchema.pollInterval.default(60),
        mcpEndpointEnabled: ProxySettingsSchema.mcpEndpointEnabled.optional(),
        mcpPublicUrl: ProxySettingsSchema.mcpPublicUrl.optional()
      }),
      response: { 200: ProxyWithTokenSchema }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const { projectId: requestedProjectId, ...body } = req.body;
      const projectId = await resolveRequestedProjectId(req, requestedProjectId, "body");
      const { proxy, proxyToken } = await server.services.agentVaultProxy.createProxy({
        projectId,
        ctx: actorContext(req),
        ...body
      });

      // The proxy exists and this response is the only copy of its token, so an audit failure must not fail it.
      try {
        await server.services.auditLog.createAuditLog({
          ...req.auditLogInfo,
          orgId: req.actor.orgId,
          projectId,
          event: {
            type: EventType.AGENT_VAULT_PROXY_REGISTER,
            metadata: {
              proxyId: proxy.id,
              name: proxy.name,
              description: proxy.description ?? null,
              mcpEndpointEnabled: proxy.mcpEndpointEnabled,
              mcpPublicUrl: proxy.mcpPublicUrl
            }
          }
        });
      } catch (error) {
        logger.error(error, `agentVaultProxyCreate: failed to write the audit log [proxyId=${proxy.id}]`);
      }

      emitAgentVaultTelemetry(server.services.telemetry, req, {
        event: PostHogEventTypes.AgentVaultProxyRegistered,
        properties: {
          proxyId: proxy.id,
          trafficPolicy: proxy.trafficPolicy,
          allowedHostCount: proxy.allowedHosts
            ? parseHostPatterns(proxy.allowedHosts, "host exception").patterns.length
            : 0,
          mcpEndpointEnabled: proxy.mcpEndpointEnabled
        }
      });

      return { proxy, proxyToken };
    }
  });

  server.route({
    method: "PATCH",
    url: "/:proxyId",
    config: { rateLimit: writeLimit },
    schema: {
      hide: false,
      operationId: "updateAgentVaultProxy",
      description: "Update an Agent Vault proxy's name, description, or settings",
      tags: [ApiDocsTags.AgentVaultProxies],
      params: z.object({ proxyId: z.string().uuid().describe(AGENT_VAULT.PROXY.proxyId) }),
      body: z
        .object({
          name: slugSchema({ max: 64, field: "Name" }).optional().describe(AGENT_VAULT.PROXY.name),
          description: ProxyDescriptionSchema.nullable().optional(),
          trafficPolicy: ProxySettingsSchema.trafficPolicy.optional(),
          allowedHosts: ProxySettingsSchema.allowedHosts.optional(),
          pollInterval: ProxySettingsSchema.pollInterval.optional(),
          mcpEndpointEnabled: ProxySettingsSchema.mcpEndpointEnabled.optional(),
          mcpPublicUrl: ProxySettingsSchema.mcpPublicUrl.optional()
        })
        .refine(
          (body) =>
            body.name !== undefined ||
            body.description !== undefined ||
            body.trafficPolicy !== undefined ||
            body.allowedHosts !== undefined ||
            body.pollInterval !== undefined ||
            body.mcpEndpointEnabled !== undefined ||
            body.mcpPublicUrl !== undefined,
          "Provide at least one setting to update"
        ),
      response: { 200: z.object({ proxy: ProxyAdminViewSchema }) }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const projectId = await server.services.agentVaultProjectResolver.resolveFromProxy(
        actorContext(req),
        req.params.proxyId
      );
      const proxy = await server.services.agentVaultProxy.updateProxy({
        projectId,
        ctx: actorContext(req),
        proxyId: req.params.proxyId,
        ...req.body
      });

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        orgId: req.actor.orgId,
        projectId,
        event: {
          type: EventType.AGENT_VAULT_PROXY_UPDATE,
          // The proxy's name as it stands after the change, so a settings-only update still names it, and the policy as
          // the proxy now reports it, so an audit log never shows the old name.
          metadata: {
            proxyId: proxy.id,
            ...req.body,
            name: proxy.name,
            ...(req.body.trafficPolicy && { trafficPolicy: proxy.trafficPolicy }),
            // The URL as stored, which is the canonical spelling of what was sent.
            ...(req.body.mcpPublicUrl !== undefined && { mcpPublicUrl: proxy.mcpPublicUrl })
          }
        }
      });

      emitAgentVaultTelemetry(server.services.telemetry, req, {
        event: PostHogEventTypes.AgentVaultProxyUpdated,
        properties: {
          proxyId: proxy.id,
          trafficPolicy: proxy.trafficPolicy,
          allowedHostCount: proxy.allowedHosts
            ? parseHostPatterns(proxy.allowedHosts, "host exception").patterns.length
            : 0,
          mcpEndpointEnabled: proxy.mcpEndpointEnabled
        }
      });

      return { proxy };
    }
  });

  server.route({
    method: "DELETE",
    url: "/:proxyId",
    config: { rateLimit: writeLimit },
    schema: {
      hide: false,
      operationId: "deleteAgentVaultProxy",
      description: "Delete an Agent Vault proxy",
      tags: [ApiDocsTags.AgentVaultProxies],
      params: z.object({ proxyId: z.string().uuid().describe(AGENT_VAULT.PROXY.proxyId) }),
      response: { 200: z.object({ proxy: z.object({ id: z.string().uuid(), name: z.string() }) }) }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const projectId = await server.services.agentVaultProjectResolver.resolveFromProxy(
        actorContext(req),
        req.params.proxyId
      );
      const proxy = await server.services.agentVaultProxy.deleteProxy({
        projectId,
        ctx: actorContext(req),
        proxyId: req.params.proxyId
      });

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        orgId: req.actor.orgId,
        projectId,
        event: { type: EventType.AGENT_VAULT_PROXY_DELETE, metadata: { proxyId: proxy.id, name: proxy.name } }
      });

      emitAgentVaultTelemetry(server.services.telemetry, req, {
        event: PostHogEventTypes.AgentVaultProxyDeleted,
        properties: { proxyId: proxy.id }
      });

      return { proxy };
    }
  });

  server.route({
    method: "POST",
    url: "/:proxyId/token-auth/proxy-token",
    config: { rateLimit: writeLimit },
    schema: {
      hide: false,
      operationId: "rotateAgentVaultProxyToken",
      description:
        "Issue a new proxy token. The proxy's earlier tokens stop working and it gets a new certificate authority.",
      tags: [ApiDocsTags.AgentVaultProxies],
      params: z.object({ proxyId: z.string().uuid().describe(AGENT_VAULT.PROXY.proxyId) }),
      response: { 200: ProxyWithTokenSchema }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const projectId = await server.services.agentVaultProjectResolver.resolveFromProxy(
        actorContext(req),
        req.params.proxyId
      );
      const { proxy, proxyToken } = await server.services.agentVaultProxy.rotateProxyToken({
        projectId,
        ctx: actorContext(req),
        proxyId: req.params.proxyId
      });

      // The old token is already dead and this response is the only copy of the new one, so an audit failure
      // must not fail it.
      try {
        await server.services.auditLog.createAuditLog({
          ...req.auditLogInfo,
          orgId: req.actor.orgId,
          projectId,
          event: {
            type: EventType.AGENT_VAULT_PROXY_TOKEN_ROTATE,
            metadata: { proxyId: proxy.id, name: proxy.name }
          }
        });
      } catch (error) {
        logger.error(error, `agentVaultProxyTokenRotate: failed to write the audit log [proxyId=${proxy.id}]`);
      }

      emitAgentVaultTelemetry(server.services.telemetry, req, {
        event: PostHogEventTypes.AgentVaultProxyTokenRotated,
        properties: { proxyId: proxy.id }
      });

      return { proxy, proxyToken };
    }
  });

  server.route({
    method: "POST",
    url: "/:proxyId/revoke",
    config: { rateLimit: writeLimit },
    schema: {
      hide: false,
      operationId: "revokeAgentVaultProxyAccess",
      description: "Revoke an Agent Vault proxy's token. Rotate its token to bring it back.",
      tags: [ApiDocsTags.AgentVaultProxies],
      params: z.object({ proxyId: z.string().uuid().describe(AGENT_VAULT.PROXY.proxyId) }),
      response: { 200: z.object({ proxy: ProxyAdminViewSchema }) }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const projectId = await server.services.agentVaultProjectResolver.resolveFromProxy(
        actorContext(req),
        req.params.proxyId
      );
      const proxy = await server.services.agentVaultProxy.revokeProxyAccess({
        projectId,
        ctx: actorContext(req),
        proxyId: req.params.proxyId
      });

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        orgId: req.actor.orgId,
        projectId,
        event: {
          type: EventType.AGENT_VAULT_PROXY_REVOKE,
          metadata: { proxyId: proxy.id, name: proxy.name }
        }
      });

      emitAgentVaultTelemetry(server.services.telemetry, req, {
        event: PostHogEventTypes.AgentVaultProxyAccessRevoked,
        properties: { proxyId: proxy.id }
      });

      return { proxy };
    }
  });
};
