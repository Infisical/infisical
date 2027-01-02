import { z } from "zod";

import { AGENT_VAULT_MCP_PUBLIC_URL_MAX_LENGTH } from "@app/ee/services/agent-vault-mcp-endpoint/agent-vault-mcp-endpoint-fns";
import { AgentVaultProxyHosting } from "@app/ee/services/agent-vault/agent-vault-enums";
import { EventType } from "@app/ee/services/audit-log/audit-log-types";
import { AGENT_VAULT } from "@app/lib/api-docs";
import { ApiDocsTags } from "@app/lib/api-docs/constants";
import { AuthMode } from "@app/lib/auth/actor-types";
import { logger } from "@app/lib/logger";
import { TelemetryEventType } from "@app/lib/telemetry/telemetry-event-type";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { slugSchema } from "@app/server/lib/schemas";
import { emitAgentVaultTelemetry } from "@app/server/lib/telemetry";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { actorContext, resolveRequestedProjectId } from "./agent-vault-router-fns";
import { AgentVaultDescriptionSchema, agentVaultListQuery, AgentVaultProjectIdSchema } from "./agent-vault-schemas";

const McpGatewayMemberViewSchema = z.object({
  id: z.string().uuid().describe(AGENT_VAULT.MCP_GATEWAY.mcpGatewayId),
  name: z.string().describe(AGENT_VAULT.MCP_GATEWAY.name),
  hosting: z.nativeEnum(AgentVaultProxyHosting).describe(AGENT_VAULT.MCP_GATEWAY.hosting),
  enabled: z.boolean().describe(AGENT_VAULT.MCP_GATEWAY.enabled),
  isAvailable: z.boolean().describe(AGENT_VAULT.MCP_GATEWAY.isAvailable),
  unavailableReason: z.string().nullable().describe(AGENT_VAULT.MCP_GATEWAY.unavailableReason),
  mcpUrl: z.string().nullable().describe(AGENT_VAULT.MCP_GATEWAY.mcpUrl),
  heartbeat: z.date().nullable().describe(AGENT_VAULT.MCP_GATEWAY.heartbeat),
  isHealthy: z.boolean().describe(AGENT_VAULT.MCP_GATEWAY.isHealthy)
});

const McpGatewayAdminViewSchema = McpGatewayMemberViewSchema.extend({
  projectId: z.string().describe(AGENT_VAULT.projectId),
  description: z.string().nullable().describe(AGENT_VAULT.MCP_GATEWAY.description),
  publicUrl: z.string().nullable().describe(AGENT_VAULT.MCP_GATEWAY.publicUrl),
  pollInterval: z.number().describe(AGENT_VAULT.MCP_GATEWAY.pollInterval),
  createdAt: z.date().describe(AGENT_VAULT.MCP_GATEWAY.createdAt),
  updatedAt: z.date().describe(AGENT_VAULT.MCP_GATEWAY.updatedAt)
}).describe(JSON.stringify({ title: "Admin view" }));

const McpGatewayWithTokenSchema = z.object({
  mcpGateway: McpGatewayAdminViewSchema,
  mcpGatewayToken: z.string().describe(AGENT_VAULT.MCP_GATEWAY.mcpGatewayToken)
});

const McpGatewayDescriptionSchema = AgentVaultDescriptionSchema.describe(AGENT_VAULT.MCP_GATEWAY.description);

// Shape and length only; the service checks it is an https origin that isn't Infisical's own.
const McpGatewayPublicUrlSchema = z
  .string()
  .trim()
  .min(1)
  .max(AGENT_VAULT_MCP_PUBLIC_URL_MAX_LENGTH)
  .describe(AGENT_VAULT.MCP_GATEWAY.publicUrl);

const McpGatewayPollIntervalSchema = z.number().int().min(10).max(300).describe(AGENT_VAULT.MCP_GATEWAY.pollInterval);

const McpGatewayIdParamsSchema = z.object({
  mcpGatewayId: z.string().uuid().describe(AGENT_VAULT.MCP_GATEWAY.mcpGatewayId)
});

export const registerAgentVaultMcpGatewayRouter = async (server: FastifyZodProvider) => {
  server.route({
    method: "GET",
    url: "/",
    config: { rateLimit: readLimit },
    schema: {
      hide: false,
      operationId: "listAgentVaultMcpGateways",
      description: "List the MCP gateways in an Agent Vault project",
      tags: [ApiDocsTags.AgentVaultMcpGateways],
      querystring: z.object({
        projectId: AgentVaultProjectIdSchema,
        orderBy: z.enum(["name", "createdAt"]).default("createdAt").describe(AGENT_VAULT.MCP_GATEWAY.orderBy),
        orderDirection: z.enum(["asc", "desc"]).default("desc").describe(AGENT_VAULT.MCP_GATEWAY.orderDirection),
        ...agentVaultListQuery(AGENT_VAULT.MCP_GATEWAY)
      }),
      response: {
        200: z.object({
          mcpGateways: z
            .union([
              McpGatewayAdminViewSchema,
              McpGatewayMemberViewSchema.describe(JSON.stringify({ title: "Member view" }))
            ])
            .array(),
          totalCount: z.number()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const { projectId: requestedProjectId, ...query } = req.query;
      const projectId = await resolveRequestedProjectId(req, requestedProjectId, "query");
      return server.services.agentVaultMcpGateway.listMcpGateways({
        projectId,
        ctx: actorContext(req),
        ...query
      });
    }
  });

  server.route({
    method: "POST",
    url: "/",
    config: { rateLimit: writeLimit },
    schema: {
      hide: false,
      operationId: "createAgentVaultMcpGateway",
      description: "Create an Agent Vault MCP gateway and issue its token",
      tags: [ApiDocsTags.AgentVaultMcpGateways],
      body: z.object({
        projectId: AgentVaultProjectIdSchema,
        name: slugSchema({ max: 64, field: "Name" }).describe(AGENT_VAULT.MCP_GATEWAY.name),
        description: McpGatewayDescriptionSchema.optional(),
        publicUrl: McpGatewayPublicUrlSchema,
        pollInterval: McpGatewayPollIntervalSchema.default(60)
      }),
      response: { 200: McpGatewayWithTokenSchema }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const { projectId: requestedProjectId, ...body } = req.body;
      const projectId = await resolveRequestedProjectId(req, requestedProjectId, "body");
      const { mcpGateway, mcpGatewayToken } = await server.services.agentVaultMcpGateway.createMcpGateway({
        projectId,
        ctx: actorContext(req),
        ...body
      });

      // The MCP gateway exists and this response is the only copy of its token, so an audit failure must not fail it.
      try {
        await server.services.auditLog.createAuditLog({
          ...req.auditLogInfo,
          orgId: req.actor.orgId,
          projectId,
          event: {
            type: EventType.AGENT_VAULT_MCP_GATEWAY_CREATE,
            metadata: {
              mcpGatewayId: mcpGateway.id,
              name: mcpGateway.name,
              description: mcpGateway.description,
              publicUrl: mcpGateway.publicUrl ?? body.publicUrl
            }
          }
        });
      } catch (error) {
        logger.error(
          error,
          `agentVaultMcpGatewayCreate: failed to write the audit log [mcpGatewayId=${mcpGateway.id}]`
        );
      }

      emitAgentVaultTelemetry(server.services.telemetry, req, {
        event: TelemetryEventType.AgentVaultMcpGatewayCreated,
        properties: { mcpGatewayId: mcpGateway.id }
      });

      return { mcpGateway, mcpGatewayToken };
    }
  });

  server.route({
    method: "PATCH",
    url: "/:mcpGatewayId",
    config: { rateLimit: writeLimit },
    schema: {
      hide: false,
      operationId: "updateAgentVaultMcpGateway",
      description:
        "Update an Agent Vault MCP gateway's name, description, public URL or poll interval. Changing the public URL disconnects the apps signed in at the old one. For the managed MCP gateway, only its description and whether it is enabled can change.",
      tags: [ApiDocsTags.AgentVaultMcpGateways],
      params: McpGatewayIdParamsSchema,
      body: z
        .object({
          name: slugSchema({ max: 64, field: "Name" }).optional().describe(AGENT_VAULT.MCP_GATEWAY.name),
          description: McpGatewayDescriptionSchema.nullable().optional(),
          publicUrl: McpGatewayPublicUrlSchema.optional(),
          pollInterval: McpGatewayPollIntervalSchema.optional(),
          enabled: z.boolean().optional().describe(AGENT_VAULT.MCP_GATEWAY.enabled)
        })
        .refine(
          (body) =>
            body.name !== undefined ||
            body.description !== undefined ||
            body.publicUrl !== undefined ||
            body.pollInterval !== undefined ||
            body.enabled !== undefined,
          "Provide at least one setting to update"
        ),
      response: { 200: z.object({ mcpGateway: McpGatewayAdminViewSchema }) }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const projectId = await server.services.agentVaultProjectResolver.resolveFromMcpGateway(
        actorContext(req),
        req.params.mcpGatewayId
      );
      const { mcpGateway, disconnectedAppSessionCount } = await server.services.agentVaultMcpGateway.updateMcpGateway({
        projectId,
        ctx: actorContext(req),
        mcpGatewayId: req.params.mcpGatewayId,
        ...req.body
      });

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        orgId: req.actor.orgId,
        projectId,
        event: {
          type: EventType.AGENT_VAULT_MCP_GATEWAY_UPDATE,
          // The name as it stands after the change, so a settings-only update still names it, and the URL as stored,
          // which is the canonical spelling of what was sent.
          metadata: {
            mcpGatewayId: mcpGateway.id,
            ...req.body,
            name: mcpGateway.name,
            ...(req.body.publicUrl !== undefined && mcpGateway.publicUrl && { publicUrl: mcpGateway.publicUrl }),
            ...(disconnectedAppSessionCount !== undefined && { disconnectedAppSessionCount })
          }
        }
      });

      emitAgentVaultTelemetry(server.services.telemetry, req, {
        event: TelemetryEventType.AgentVaultMcpGatewayUpdated,
        properties: {
          mcpGatewayId: mcpGateway.id,
          publicUrlChanged: req.body.publicUrl !== undefined,
          ...(req.body.enabled !== undefined && { enabled: req.body.enabled })
        }
      });

      return { mcpGateway };
    }
  });

  server.route({
    method: "DELETE",
    url: "/:mcpGatewayId",
    config: { rateLimit: writeLimit },
    schema: {
      hide: false,
      operationId: "deleteAgentVaultMcpGateway",
      description: "Delete an Agent Vault MCP gateway. Apps connected through it are disconnected.",
      tags: [ApiDocsTags.AgentVaultMcpGateways],
      params: McpGatewayIdParamsSchema,
      response: { 200: z.object({ mcpGateway: z.object({ id: z.string().uuid(), name: z.string() }) }) }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const projectId = await server.services.agentVaultProjectResolver.resolveFromMcpGateway(
        actorContext(req),
        req.params.mcpGatewayId
      );
      const { disconnectedAppSessionCount, ...mcpGateway } =
        await server.services.agentVaultMcpGateway.deleteMcpGateway({
          projectId,
          ctx: actorContext(req),
          mcpGatewayId: req.params.mcpGatewayId
        });

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        orgId: req.actor.orgId,
        projectId,
        event: {
          type: EventType.AGENT_VAULT_MCP_GATEWAY_DELETE,
          metadata: { mcpGatewayId: mcpGateway.id, name: mcpGateway.name, disconnectedAppSessionCount }
        }
      });

      emitAgentVaultTelemetry(server.services.telemetry, req, {
        event: TelemetryEventType.AgentVaultMcpGatewayDeleted,
        properties: { mcpGatewayId: mcpGateway.id }
      });

      return { mcpGateway };
    }
  });

  server.route({
    method: "POST",
    url: "/:mcpGatewayId/token-auth/mcp-gateway-token",
    config: { rateLimit: writeLimit },
    schema: {
      hide: false,
      operationId: "rotateAgentVaultMcpGatewayToken",
      description: "Issue a new MCP gateway token. The MCP gateway's earlier tokens stop working.",
      tags: [ApiDocsTags.AgentVaultMcpGateways],
      params: McpGatewayIdParamsSchema,
      response: { 200: McpGatewayWithTokenSchema }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const projectId = await server.services.agentVaultProjectResolver.resolveFromMcpGateway(
        actorContext(req),
        req.params.mcpGatewayId
      );
      const { mcpGateway, mcpGatewayToken } = await server.services.agentVaultMcpGateway.rotateMcpGatewayToken({
        projectId,
        ctx: actorContext(req),
        mcpGatewayId: req.params.mcpGatewayId
      });

      // The old token is already dead and this response is the only copy of the new one, so an audit failure
      // must not fail it.
      try {
        await server.services.auditLog.createAuditLog({
          ...req.auditLogInfo,
          orgId: req.actor.orgId,
          projectId,
          event: {
            type: EventType.AGENT_VAULT_MCP_GATEWAY_TOKEN_ROTATE,
            metadata: { mcpGatewayId: mcpGateway.id, name: mcpGateway.name }
          }
        });
      } catch (error) {
        logger.error(
          error,
          `agentVaultMcpGatewayTokenRotate: failed to write the audit log [mcpGatewayId=${mcpGateway.id}]`
        );
      }

      emitAgentVaultTelemetry(server.services.telemetry, req, {
        event: TelemetryEventType.AgentVaultMcpGatewayTokenRotated,
        properties: { mcpGatewayId: mcpGateway.id }
      });

      return { mcpGateway, mcpGatewayToken };
    }
  });

  server.route({
    method: "POST",
    url: "/:mcpGatewayId/revoke",
    config: { rateLimit: writeLimit },
    schema: {
      hide: false,
      operationId: "revokeAgentVaultMcpGatewayAccess",
      description:
        "Revoke an Agent Vault MCP gateway's token, which stops it serving apps. Rotate its token to bring it back.",
      tags: [ApiDocsTags.AgentVaultMcpGateways],
      params: McpGatewayIdParamsSchema,
      response: { 200: z.object({ mcpGateway: McpGatewayAdminViewSchema }) }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const projectId = await server.services.agentVaultProjectResolver.resolveFromMcpGateway(
        actorContext(req),
        req.params.mcpGatewayId
      );
      const mcpGateway = await server.services.agentVaultMcpGateway.revokeMcpGatewayAccess({
        projectId,
        ctx: actorContext(req),
        mcpGatewayId: req.params.mcpGatewayId
      });

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        orgId: req.actor.orgId,
        projectId,
        event: {
          type: EventType.AGENT_VAULT_MCP_GATEWAY_REVOKE,
          metadata: { mcpGatewayId: mcpGateway.id, name: mcpGateway.name }
        }
      });

      emitAgentVaultTelemetry(server.services.telemetry, req, {
        event: TelemetryEventType.AgentVaultMcpGatewayAccessRevoked,
        properties: { mcpGatewayId: mcpGateway.id }
      });

      return { mcpGateway };
    }
  });
};
