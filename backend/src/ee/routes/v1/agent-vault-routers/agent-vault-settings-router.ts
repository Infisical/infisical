import { z } from "zod";

import { AgentVaultAccessState } from "@app/domains/agent-vault/agent-vault/ce/module";
import {
  AgentVaultAllowedAppsResponseSchema,
  AgentVaultAllowedAppsUpdateSchema
} from "@app/ee/services/agent-vault-allowed-apps/agent-vault-allowed-apps-schemas";
import {
  AgentVaultSessionLogCorsProbeResponseSchema,
  AgentVaultSessionLogHealthResponseSchema,
  AgentVaultSessionLogSettingsResponseSchema,
  AgentVaultSessionLogSettingsUpdateSchema
} from "@app/ee/services/agent-vault-session-log/agent-vault-session-log-schemas";
import { buildSessionLogSettingsAuditMetadata } from "@app/ee/services/agent-vault-session-log/agent-vault-session-log-storage-fns";
import { EventType } from "@app/ee/services/audit-log/audit-log-types";
import { AGENT_VAULT } from "@app/lib/api-docs";
import { ApiDocsTags } from "@app/lib/api-docs/constants";
import { AuthMode } from "@app/lib/auth/actor-types";
import { TelemetryEventType } from "@app/lib/telemetry/telemetry-event-type";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { addNoCacheHeaders } from "@app/server/lib/caching";
import { emitAgentVaultTelemetry } from "@app/server/lib/telemetry";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { actorContext, resolveRequestedProjectId } from "./agent-vault-router-fns";
import { AgentVaultProjectIdSchema } from "./agent-vault-schemas";

export const registerAgentVaultSettingsRouter = async (server: FastifyZodProvider) => {
  // Org-wide: the plan and the free monthly count belong to the root organization, not a project.
  server.route({
    method: "GET",
    url: "/access",
    config: { rateLimit: readLimit },
    schema: {
      hide: true,
      operationId: "getAgentVaultAccess",
      description: "Whether the organization can broker credentials, and its free usage this month",
      tags: [ApiDocsTags.AgentVaultSettings],
      response: {
        200: z.object({
          access: z.object({
            state: z.nativeEnum(AgentVaultAccessState).describe(AGENT_VAULT.ACCESS.state),
            allowed: z.boolean().describe(AGENT_VAULT.ACCESS.allowed),
            freeUsage: z
              .object({
                used: z.number().int().describe(AGENT_VAULT.ACCESS.used),
                limit: z.number().int().describe(AGENT_VAULT.ACCESS.limit),
                resetsAt: z.date().describe(AGENT_VAULT.ACCESS.resetsAt)
              })
              .nullable()
              .describe(AGENT_VAULT.ACCESS.freeUsage),
            warn: z.boolean().describe(AGENT_VAULT.ACCESS.warn)
          })
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => ({
      access: (await server.services.agentVaultAccessService.getAccess(req.actor.orgId)).toJSON()
    })
  });

  server.route({
    method: "GET",
    url: "/session-logs",
    config: { rateLimit: readLimit },
    schema: {
      hide: false,
      operationId: "getAgentVaultSessionLogSettings",
      description: "Gets the session log settings",
      tags: [ApiDocsTags.AgentVaultSettings],
      querystring: z.object({ projectId: AgentVaultProjectIdSchema }),
      response: { 200: AgentVaultSessionLogSettingsResponseSchema }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) =>
      server.services.agentVaultSessionLog.getSessionLogSettings({
        projectId: await resolveRequestedProjectId(req, req.query.projectId, "query"),
        ctx: actorContext(req)
      })
  });

  server.route({
    method: "PATCH",
    url: "/session-logs",
    config: { rateLimit: writeLimit },
    schema: {
      hide: false,
      operationId: "updateAgentVaultSessionLogSettings",
      description: "Updates the session log settings",
      tags: [ApiDocsTags.AgentVaultSettings],
      querystring: z.object({ projectId: AgentVaultProjectIdSchema }),
      body: AgentVaultSessionLogSettingsUpdateSchema,
      response: { 200: AgentVaultSessionLogSettingsResponseSchema }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const projectId = await resolveRequestedProjectId(req, req.query.projectId, "query");
      const { settings, defaultStorage, appConnectionName, previous } =
        await server.services.agentVaultSessionLog.updateSessionLogSettings({
          projectId,
          ctx: actorContext(req),
          ...req.body
        });

      const metadata = buildSessionLogSettingsAuditMetadata({ settings, appConnectionName, previous });
      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        orgId: req.actor.orgId,
        projectId,
        event: { type: EventType.AGENT_VAULT_SESSION_LOG_SETTINGS_UPDATE, metadata }
      });

      emitAgentVaultTelemetry(server.services.telemetry, req, {
        event: TelemetryEventType.AgentVaultSessionLogSettingsUpdated,
        properties: { enabled: metadata.enabled, storageType: metadata.storageType }
      });

      return { settings, defaultStorage };
    }
  });

  server.route({
    method: "GET",
    url: "/allowed-apps",
    config: { rateLimit: readLimit },
    schema: {
      hide: false,
      operationId: "getAgentVaultAllowedApps",
      description: "Gets which apps members can connect to the project through its MCP gateways",
      tags: [ApiDocsTags.AgentVaultSettings],
      querystring: z.object({ projectId: AgentVaultProjectIdSchema }),
      response: { 200: AgentVaultAllowedAppsResponseSchema }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => ({
      allowedApps: await server.services.agentVaultAllowedApps.getAllowedApps({
        projectId: await resolveRequestedProjectId(req, req.query.projectId, "query"),
        ctx: actorContext(req)
      })
    })
  });

  server.route({
    method: "PATCH",
    url: "/allowed-apps",
    config: { rateLimit: writeLimit },
    schema: {
      hide: false,
      operationId: "updateAgentVaultAllowedApps",
      description:
        "Updates which apps members can connect to the project through its MCP gateways. Blocking an app disconnects its existing connections.",
      tags: [ApiDocsTags.AgentVaultSettings],
      querystring: z.object({ projectId: AgentVaultProjectIdSchema }),
      body: AgentVaultAllowedAppsUpdateSchema,
      response: { 200: AgentVaultAllowedAppsResponseSchema }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const projectId = await resolveRequestedProjectId(req, req.query.projectId, "query");
      const { apps, allowOtherApps } = req.body;
      const { allowedApps, changes, disconnectedAppSessionCount } =
        await server.services.agentVaultAllowedApps.updateAllowedApps({
          projectId,
          ctx: actorContext(req),
          apps,
          allowOtherApps
        });

      // A save that flips nothing can still disconnect an app a pod on the previous release let sign in.
      if (changes.apps || changes.allowOtherApps !== undefined || disconnectedAppSessionCount > 0) {
        await server.services.auditLog.createAuditLog({
          ...req.auditLogInfo,
          orgId: req.actor.orgId,
          projectId,
          event: {
            type: EventType.AGENT_VAULT_ALLOWED_APPS_UPDATE,
            metadata: { ...changes, disconnectedAppSessionCount }
          }
        });
      }

      return { allowedApps };
    }
  });

  server.route({
    method: "GET",
    url: "/session-logs/health",
    config: { rateLimit: readLimit },
    schema: {
      hide: true,
      operationId: "getAgentVaultSessionLogHealth",
      description: "Gets whether Infisical can use the AWS connection for session logs",
      tags: [ApiDocsTags.AgentVaultSettings],
      querystring: z.object({ projectId: AgentVaultProjectIdSchema }),
      response: { 200: AgentVaultSessionLogHealthResponseSchema }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req, reply) => {
      addNoCacheHeaders(reply);
      return server.services.agentVaultSessionLog.getSessionLogHealth({
        projectId: await resolveRequestedProjectId(req, req.query.projectId, "query"),
        ctx: actorContext(req)
      });
    }
  });

  server.route({
    method: "GET",
    url: "/session-logs/cors-probe",
    config: { rateLimit: readLimit },
    schema: {
      hide: true,
      operationId: "getAgentVaultSessionLogCorsProbe",
      description: "Gets a presigned URL for checking the bucket's CORS rule",
      tags: [ApiDocsTags.AgentVaultSettings],
      querystring: z.object({ projectId: AgentVaultProjectIdSchema }),
      response: { 200: AgentVaultSessionLogCorsProbeResponseSchema }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req, reply) => {
      addNoCacheHeaders(reply);
      return server.services.agentVaultSessionLog.getSessionLogCorsProbe({
        projectId: await resolveRequestedProjectId(req, req.query.projectId, "query"),
        ctx: actorContext(req)
      });
    }
  });
};
