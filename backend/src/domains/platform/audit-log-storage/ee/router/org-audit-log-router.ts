import { z } from "zod";

import { AuditLogsSchema } from "@app/db/schemas";
import { AuditLogEventClass, EventType } from "@app/domains/platform/audit-log-core/ce/module";
import { ApiDocsTags, AUDIT_LOG_SETTINGS, AUDIT_LOGS } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { auditLogCountLimit, readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AuditLogMatchCount } from "../models/audit-log-match-count";
import {
  auditLogDateRange,
  auditLogFilterQuerySchema,
  auditLogListQuerySchema,
  AuditLogSettingsResponseSchema,
  updateAuditLogSettingsBodySchema
} from "./audit-log-schemas";
import { recordAuditLogsViewed } from "./audit-logs-viewed";
import type { TAuditLogRouterServices } from "./types";

// Mounted under /organization.
export const registerOrgAuditLogRouter = async (
  server: FastifyZodProvider,
  {
    auditLogQueryService,
    auditLogSettingsService,
    auditLogStorageService,
    auditLogRecorderService,
    telemetry
  }: TAuditLogRouterServices
) => {
  server.route({
    method: "GET",
    url: "/audit-log-settings",
    config: {
      rateLimit: readLimit
    },
    schema: {
      hide: false,
      operationId: "getOrganizationAuditLogSettings",
      tags: [ApiDocsTags.AuditLogs],
      description: "Get which audit log event classes the organization records",
      response: {
        200: AuditLogSettingsResponseSchema
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const auditLogSettings = await auditLogSettingsService.getOrgSettings(req.actor);
      return { auditLogSettings };
    }
  });

  server.route({
    method: "PUT",
    url: "/audit-log-settings",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      hide: false,
      operationId: "updateOrganizationAuditLogSettings",
      tags: [ApiDocsTags.AuditLogs],
      description:
        "Update which audit log event classes the organization records. Requires the organization admin role.",
      body: updateAuditLogSettingsBodySchema(AUDIT_LOG_SETTINGS.UPDATE_ORG.isEnabled),
      response: {
        200: AuditLogSettingsResponseSchema
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const auditLogSettings = await auditLogSettingsService.updateOrgSettings({
        actor: req.actor,
        eventClasses: req.body.eventClasses
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.UPDATE_AUDIT_LOG_SETTINGS,
          metadata: {
            scope: "organization",
            eventClasses: req.body.eventClasses
          }
        }
      });

      return { auditLogSettings };
    }
  });

  server.route({
    method: "GET",
    url: "/audit-logs",
    config: {
      rateLimit: readLimit
    },
    schema: {
      hide: false,
      operationId: "listOrganizationAuditLogs",
      tags: [ApiDocsTags.AuditLogs],
      description: "Get all audit logs for an organization",
      querystring: auditLogListQuerySchema,
      response: {
        200: z.object({
          auditLogs: AuditLogsSchema.omit({
            eventMetadata: true,
            eventType: true,
            actor: true,
            actorMetadata: true
          })
            .merge(
              z.object({
                event: z.object({
                  type: z.string(),
                  class: z.nativeEnum(AuditLogEventClass),
                  metadata: z.any()
                }),
                actor: z.object({
                  type: z.string(),
                  metadata: z.any()
                })
              })
            )
            .array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const dateRange = auditLogDateRange(req.query);
      const auditLogs = await auditLogQueryService.listAuditLogs({
        filter: {
          ...req.query,
          ...dateRange,
          auditLogActorId: req.query.actor
        },
        actor: req.actor
      });

      if (req.query.offset === 0) {
        await auditLogRecorderService.record(req.actor, {
          projectId: req.query.projectId,
          event: {
            type: EventType.VIEW_AUDIT_LOGS,
            metadata: {}
          }
        });
        recordAuditLogsViewed(telemetry, req, {
          projectId: req.query.projectId,
          resultCount: auditLogs.length,
          ...dateRange
        });
      }

      return { auditLogs };
    }
  });

  server.route({
    method: "GET",
    url: "/audit-logs/count",
    config: {
      rateLimit: auditLogCountLimit
    },
    schema: {
      hide: false,
      operationId: "countOrganizationAuditLogs",
      tags: [ApiDocsTags.AuditLogs],
      description: `Count audit logs for an organization that match the same filters as the export. The count stops at ${AuditLogMatchCount.CAP.toLocaleString("en-US")}.`,
      querystring: auditLogFilterQuerySchema,
      response: {
        200: z.object({
          count: z.number().describe(AUDIT_LOGS.COUNT.count),
          truncated: z.boolean().describe(AUDIT_LOGS.COUNT.truncated)
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) =>
      auditLogQueryService.countAuditLogs({
        filter: {
          ...req.query,
          ...auditLogDateRange(req.query),
          auditLogActorId: req.query.actor
        },
        actor: req.actor
      })
  });

  server.route({
    method: "GET",
    url: "/audit-logs/postgres-storage-status",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "getOrganizationAuditLogPostgresStorageStatus",
      tags: [ApiDocsTags.AuditLogs],
      description: "Get the PostgreSQL audit log storage status for an organization",
      response: {
        200: z.object({
          clickHouseConfigured: z.boolean(),
          auditLogGenerationDisabled: z.boolean(),
          auditLogStorageDisabled: z.boolean(),
          auditLogRowCount: z.number()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => auditLogStorageService.getPostgresStorageStatus(req.actor)
  });
};
