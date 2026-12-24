import { AsyncResource } from "node:async_hooks";

import { z } from "zod";

import { AuditLogsSchema } from "@app/db/schemas";
import { AuditLogEventClass, EventType } from "@app/domains/platform/audit-log-core/ce/module";
import { ApiDocsTags, AUDIT_LOG_SETTINGS, AUDIT_LOGS } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { auditLogCountLimit, auditLogExportLimit, readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { addNoCacheHeaders } from "@app/server/lib/caching";
import { getClientDisconnectSignal } from "@app/server/lib/client-disconnect";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AuditLogExport } from "../models/audit-log-export";
import { AuditLogMatchCount } from "../models/audit-log-match-count";
import {
  auditLogDateRange,
  auditLogExportQuerySchema,
  auditLogFilterQuerySchema,
  auditLogListQuerySchema,
  AuditLogSettingsResponseSchema,
  exportAuditFiltersOf,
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
    url: "/audit-logs/export",
    exposeHeadRoute: false,
    config: {
      rateLimit: auditLogExportLimit
    },
    schema: {
      hide: false,
      operationId: "exportOrganizationAuditLogs",
      tags: [ApiDocsTags.AuditLogs],
      description: `Download audit logs for an organization that match the applied filters as a JSON or CSV file, up to ${AuditLogExport.MAX_ROWS.toLocaleString("en-US")} newest events. Limited to 5 requests per minute per IP on Infisical Cloud.`,
      querystring: auditLogExportQuerySchema,
      response: {
        200: z.any().describe(
          JSON.stringify({
            headers: {
              [AuditLogExport.COUNT_HEADER]: {
                description: AUDIT_LOGS.FILE_EXPORT.countHeader,
                type: "integer"
              },
              [AuditLogExport.TRUNCATED_HEADER]: {
                description: AUDIT_LOGS.FILE_EXPORT.truncatedHeader,
                type: "boolean"
              }
            },
            content: {
              "application/json": {
                schema: { type: "string", format: "binary", description: AUDIT_LOGS.FILE_EXPORT.jsonFile }
              },
              "text/csv": {
                schema: { type: "string", format: "binary", description: AUDIT_LOGS.FILE_EXPORT.csvFile }
              }
            }
          })
        )
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req, reply) => {
      const { format, ...query } = req.query;
      const dateRange = auditLogDateRange(query);
      const signal = getClientDisconnectSignal(reply);

      const result = await auditLogQueryService.exportAuditLogs({
        filter: { ...query, ...dateRange, auditLogActorId: query.actor },
        format,
        actor: req.actor,
        signal
      });

      if (signal.aborted) {
        result.stream.destroy();
        return reply;
      }

      // Recorded once the file is sent or the download stops, so `completed` says whether the caller got all of it.
      let isAuditRecorded = false;
      const recordExportAudit = (completed: boolean) => {
        if (isAuditRecorded || reply.raw.statusCode >= 400) return;
        isAuditRecorded = true;
        const filters = exportAuditFiltersOf(req.query);
        void auditLogRecorderService.record(req.actor, {
          projectId: query.projectId,
          event: {
            type: EventType.EXPORT_AUDIT_LOGS,
            metadata: {
              format,
              exportedCount: result.exportedCount,
              truncated: result.truncated,
              completed,
              ...dateRange,
              ...(Object.keys(filters).length > 0 ? { filters } : {})
            }
          }
        });
      };

      // Bound to the request's async context, which the recorder reads the caller's IP and user agent from, because
      // a socket event can fire outside it.
      reply.raw.once(
        "finish",
        AsyncResource.bind(() => recordExportAudit(true))
      );
      reply.raw.once(
        "close",
        AsyncResource.bind(() => {
          if (reply.raw.headersSent) {
            recordExportAudit(reply.raw.writableFinished);
          }
        })
      );

      addNoCacheHeaders(reply);
      reply.header("Content-Type", result.contentType);
      reply.header("Content-Disposition", `attachment; filename="${result.filename}"`);
      reply.header("X-Content-Type-Options", "nosniff");
      reply.header(AuditLogExport.COUNT_HEADER, String(result.exportedCount));
      reply.header(AuditLogExport.TRUNCATED_HEADER, String(result.truncated));
      reply.header(
        "Access-Control-Expose-Headers",
        `Content-Disposition, ${AuditLogExport.COUNT_HEADER}, ${AuditLogExport.TRUNCATED_HEADER}`
      );

      return reply.send(result.stream);
    }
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
