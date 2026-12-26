import { z } from "zod";

import { EventType } from "@app/domains/platform/audit-log-core/ce/module";
import { ApiDocsTags, AUDIT_LOG_SETTINGS } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AuditLogSettingsResponseSchema, updateAuditLogSettingsBodySchema } from "./audit-log-schemas";
import type { TAuditLogRouterServices } from "./types";

// Mounted under /projects.
export const registerProjectAuditLogSettingsRouter = async (
  server: FastifyZodProvider,
  {
    auditLogSettingsService,
    auditLogRecorderService
  }: Pick<TAuditLogRouterServices, "auditLogSettingsService" | "auditLogRecorderService">
) => {
  server.route({
    method: "GET",
    url: "/:projectId/audit-log-settings",
    config: {
      rateLimit: readLimit
    },
    schema: {
      hide: false,
      operationId: "getProjectAuditLogSettings",
      tags: [ApiDocsTags.AuditLogs],
      description: "Get which audit log event classes the project records",
      params: z.object({
        projectId: z.string().trim().min(1).max(36).describe(AUDIT_LOG_SETTINGS.GET_PROJECT.projectId)
      }),
      response: {
        200: AuditLogSettingsResponseSchema
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const auditLogSettings = await auditLogSettingsService.getProjectSettings({
        actor: req.actor,
        projectId: req.params.projectId
      });
      return { auditLogSettings };
    }
  });

  server.route({
    method: "PUT",
    url: "/:projectId/audit-log-settings",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      hide: false,
      operationId: "updateProjectAuditLogSettings",
      tags: [ApiDocsTags.AuditLogs],
      description: "Update which audit log event classes the project records. Requires the project admin role.",
      params: z.object({
        projectId: z.string().trim().min(1).max(36).describe(AUDIT_LOG_SETTINGS.UPDATE_PROJECT.projectId)
      }),
      body: updateAuditLogSettingsBodySchema(AUDIT_LOG_SETTINGS.UPDATE_PROJECT.isEnabled),
      response: {
        200: AuditLogSettingsResponseSchema
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const auditLogSettings = await auditLogSettingsService.updateProjectSettings({
        actor: req.actor,
        projectId: req.params.projectId,
        eventClasses: req.body.eventClasses
      });

      await auditLogRecorderService.record(req.actor, {
        projectId: req.params.projectId,
        event: {
          type: EventType.UPDATE_AUDIT_LOG_SETTINGS,
          metadata: {
            scope: "project",
            eventClasses: req.body.eventClasses
          }
        }
      });

      return { auditLogSettings };
    }
  });
};
