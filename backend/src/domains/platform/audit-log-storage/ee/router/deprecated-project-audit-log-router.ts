import { z } from "zod";

import { AuditLogsSchema } from "@app/db/schemas";
import { EventType, UserAgentType } from "@app/domains/platform/audit-log-core/ce/module";
import { AUDIT_LOGS } from "@app/lib/api-docs";
import { ActorType, AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { auditLogDateRange, withinAuditLogDateRange } from "./audit-log-schemas";
import { recordAuditLogsViewed } from "./audit-logs-viewed";
import type { TAuditLogRouterServices } from "./types";

// Mounted under /workspace. Kept because it has long been in the public API docs; GET /api/v1/organization/audit-logs
// does the same and more.
export const registerDeprecatedProjectAuditLogRouter = async (
  server: FastifyZodProvider,
  { auditLogQueryService, telemetry }: Pick<TAuditLogRouterServices, "auditLogQueryService" | "telemetry">
) => {
  server.route({
    method: "GET",
    url: "/:workspaceId/audit-logs",
    config: {
      rateLimit: readLimit
    },
    schema: {
      description: "Return audit logs",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        workspaceId: z.string().trim().describe(AUDIT_LOGS.EXPORT.projectId)
      }),
      querystring: z
        .object({
          eventType: z.nativeEnum(EventType).optional().describe(AUDIT_LOGS.EXPORT.eventType),
          userAgentType: z.nativeEnum(UserAgentType).optional().describe(AUDIT_LOGS.EXPORT.userAgentType),
          startDate: z.string().datetime().optional().describe(AUDIT_LOGS.EXPORT.startDate),
          endDate: z.string().datetime().optional().describe(AUDIT_LOGS.EXPORT.endDate),
          offset: z.coerce.number().default(0).describe(AUDIT_LOGS.EXPORT.offset),
          limit: z.coerce.number().max(1000).default(20).describe(AUDIT_LOGS.EXPORT.limit),
          actor: z.string().optional().describe(AUDIT_LOGS.EXPORT.actor),
          actorType: z.nativeEnum(ActorType).optional().describe(AUDIT_LOGS.EXPORT.actorType)
        })
        .superRefine(withinAuditLogDateRange),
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
                project: z
                  .object({
                    name: z.string(),
                    slug: z.string()
                  })
                  .optional(),
                event: z.object({
                  type: z.string(),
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
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.API_KEY, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const dateRange = auditLogDateRange(req.query);
      const auditLogs = await auditLogQueryService.listAuditLogs({
        actor: req.actor,
        filter: {
          ...req.query,
          ...dateRange,
          projectId: req.params.workspaceId,
          auditLogActorId: req.query.actor,
          eventType: req.query.eventType ? [req.query.eventType] : undefined
        }
      });

      if (req.query.offset === 0) {
        recordAuditLogsViewed(telemetry, req, {
          projectId: req.params.workspaceId,
          resultCount: auditLogs.length,
          ...dateRange
        });
      }

      return { auditLogs };
    }
  });
};
