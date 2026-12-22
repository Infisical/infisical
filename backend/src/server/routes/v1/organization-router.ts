import RE2 from "re2";
import { z } from "zod";

import {
  AccessScope,
  AuditLogsSchema,
  GroupsSchema,
  OrgMembershipsSchema,
  OrgMembershipStatus,
  OrgRolesSchema
} from "@app/db/schemas";
import { AUDIT_LOG_MATCH_COUNT_CAP } from "@app/ee/services/audit-log/audit-log-count-fns";
import { AuditLogEventClass } from "@app/ee/services/audit-log/audit-log-event-classes";
import {
  AUDIT_LOG_EXPORT_COUNT_HEADER,
  AUDIT_LOG_EXPORT_MAX_ROWS,
  AUDIT_LOG_EXPORT_TRUNCATED_HEADER,
  AUDIT_LOG_SAFE_METADATA_KEY_RE,
  AuditLogExportFormat
} from "@app/ee/services/audit-log/audit-log-export-fns";
import {
  AuditLogSettingsResponseSchema,
  updateAuditLogSettingsBodySchema
} from "@app/ee/services/audit-log/audit-log-settings-schemas";
import { Event, EventType, MAX_AUDIT_LOG_RANGE_MS, UserAgentType } from "@app/ee/services/audit-log/audit-log-types";
import { KeyStorePrefixes, KeyStoreTtls } from "@app/keystore/keystore";
import { ApiDocsTags, AUDIT_LOG_SETTINGS, AUDIT_LOGS, ORGANIZATIONS } from "@app/lib/api-docs";
import { ActorType, AuthMode, MfaMethod } from "@app/lib/auth/actor-types";
import { getLastMidnightDateISO, removeTrailingSlash } from "@app/lib/fn";
import { JobState } from "@app/queue/queue-service";
import {
  aiPromptLimit,
  auditLogCountLimit,
  auditLogExportLimit,
  readLimit,
  writeLimit
} from "@app/server/config/rateLimiter";
import { addNoCacheHeaders } from "@app/server/lib/caching";
import { getClientDisconnectSignal } from "@app/server/lib/client-disconnect";
import { auditSafeText, GenericResourceNameSchema, SECRET_NAME_MAX_LENGTH, slugSchema } from "@app/server/lib/schemas";
import { getTelemetryDistinctId } from "@app/server/lib/telemetry";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";
import { sanitizedOrganizationSchema } from "@app/services/org/org-schema";
import { PostHogEventTypes } from "@app/services/telemetry/telemetry-types";

import { integrationAuthPubSchema, SanitizedUserSchema } from "../sanitizedSchemas";

const OrgMemberUserSchema = SanitizedUserSchema.pick({
  username: true,
  email: true,
  firstName: true,
  lastName: true,
  id: true
}).merge(z.object({ publicKey: z.string().nullable().optional(), superAdmin: z.boolean().nullish() }));

const OrgUserAccessGroupSchema = GroupsSchema.pick({ id: true, name: true, slug: true }).extend({
  roles: z
    .object({
      role: z.string().describe(ORGANIZATIONS.LIST_USER_ACCESS.groupRole),
      roleId: z.string().uuid().nullable().describe(ORGANIZATIONS.LIST_USER_ACCESS.groupRoleId)
    })
    .array()
    .describe(ORGANIZATIONS.LIST_USER_ACCESS.groupRoles)
});

const commaSeparatedEnumList = <T extends z.EnumLike>(enumObj: T) => {
  const values = Object.values(enumObj);
  return z
    .string()
    .max(values.join(",").length)
    .optional()
    .transform((val) => (val ? [...new Set(val.split(","))] : undefined))
    .pipe(z.nativeEnum(enumObj).array().max(values.length).optional());
};

const parseEventMetadataFilter = (val: string | undefined) => {
  if (!val) {
    return undefined;
  }

  const pairs = val.split(",");

  return pairs.reduce(
    (acc, pair) => {
      const eqIdx = pair.indexOf("=");
      if (eqIdx > 0) {
        const key = pair.slice(0, eqIdx);
        const value = pair.slice(eqIdx + 1);
        if (value) acc[key] = value;
      }
      return acc;
    },
    {} as Record<string, string>
  );
};

const auditLogFilterFields = {
  projectId: z.string().optional().describe(AUDIT_LOGS.EXPORT.projectId),
  environment: z.string().optional().describe(AUDIT_LOGS.EXPORT.environment),
  actorType: z.nativeEnum(ActorType).optional().describe(AUDIT_LOGS.EXPORT.actorType),
  secretPath: z
    .string()
    .optional()
    .transform((val) => (!val ? val : removeTrailingSlash(val)))
    .describe(AUDIT_LOGS.EXPORT.secretPath),
  secretKey: z.string().optional().describe(AUDIT_LOGS.EXPORT.secretKey),
  eventType: commaSeparatedEnumList(EventType),
  eventClass: commaSeparatedEnumList(AuditLogEventClass).describe(AUDIT_LOGS.EXPORT.eventClass),
  userAgentType: z.nativeEnum(UserAgentType).optional().describe(AUDIT_LOGS.EXPORT.userAgentType),
  eventMetadata: z.string().optional().transform(parseEventMetadataFilter).describe(AUDIT_LOGS.EXPORT.eventMetadata),
  startDate: z.string().datetime().optional().describe(AUDIT_LOGS.EXPORT.startDate),
  endDate: z.string().datetime().optional().describe(AUDIT_LOGS.EXPORT.endDate),
  actor: z.string().optional().describe(AUDIT_LOGS.EXPORT.actor),
  certificate: z
    .string()
    .trim()
    .min(1)
    .max(255)
    .regex(new RE2("^[^\\x00-\\x1f\\x7f]+$"), "Certificate filter can't contain control characters")
    .optional()
    .describe(AUDIT_LOGS.EXPORT.certificate)
};

const withinAuditLogDateRange = (el: { startDate?: string; endDate?: string }, ctx: z.RefinementCtx) => {
  if (el.endDate && el.startDate) {
    const startDate = new Date(el.startDate);
    const endDate = new Date(el.endDate);
    if (endDate < startDate) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["endDate"],
        message: "End date cannot be before start date"
      });
    }
    if (endDate.getTime() - startDate.getTime() > MAX_AUDIT_LOG_RANGE_MS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["endDate"],
        message: "Dates must be within 3 months"
      });
    }
  }
};

const auditLogFilterQuerySchema = z.object(auditLogFilterFields).superRefine(withinAuditLogDateRange);

const OMITTED_EXPORT_AUDIT_FIELDS = new Set(["projectId", "format", "startDate", "endDate"]);

const auditLogExportQuerySchema = z
  .object({
    ...auditLogFilterFields,
    projectId: z.string().trim().min(1).max(36).optional().describe(AUDIT_LOGS.EXPORT.projectId),
    environment: auditSafeText(z.string().trim().min(1).max(255)).optional().describe(AUDIT_LOGS.EXPORT.environment),
    secretPath: auditSafeText(z.string().min(1).max(5200))
      .optional()
      .transform((val) => (!val ? val : removeTrailingSlash(val)))
      .describe(AUDIT_LOGS.EXPORT.secretPath),
    secretKey: auditSafeText(z.string().min(1))
      .refine(
        (val) => [...val].length <= SECRET_NAME_MAX_LENGTH,
        `Secret key must be ${SECRET_NAME_MAX_LENGTH} or fewer characters`
      )
      .optional()
      .describe(AUDIT_LOGS.EXPORT.secretKey),
    actor: auditSafeText(z.string().trim().min(1).max(255)).optional().describe(AUDIT_LOGS.EXPORT.actor),
    certificate: auditSafeText(z.string().trim().min(1).max(255)).optional().describe(AUDIT_LOGS.EXPORT.certificate),
    eventMetadata: auditSafeText(z.string().max(2048))
      .optional()
      .transform(parseEventMetadataFilter)
      .describe(AUDIT_LOGS.FILE_EXPORT.eventMetadata),
    format: z
      .nativeEnum(AuditLogExportFormat)
      .default(AuditLogExportFormat.Json)
      .describe(AUDIT_LOGS.FILE_EXPORT.format)
  })
  .superRefine((el, ctx) => {
    withinAuditLogDateRange(
      {
        startDate: el.startDate || getLastMidnightDateISO(),
        endDate: el.endDate || new Date().toISOString()
      },
      ctx
    );

    if (!el.projectId) {
      if (el.environment) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["environment"],
          message: "projectId is required when filtering by environment"
        });
      }
      if (el.secretPath) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["secretPath"],
          message: "projectId is required when filtering by secretPath"
        });
      }
      if (el.secretKey) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["secretKey"],
          message: "projectId is required when filtering by secretKey"
        });
      }
    }

    if (el.eventMetadata) {
      for (const key of Object.keys(el.eventMetadata)) {
        if (!AUDIT_LOG_SAFE_METADATA_KEY_RE.test(key)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["eventMetadata"],
            message: "Event metadata keys may only contain letters, numbers, and underscores"
          });
          break;
        }
      }
    }
  });

type TExportAuditFilters = NonNullable<Extract<Event, { type: EventType.EXPORT_AUDIT_LOGS }>["metadata"]["filters"]>;

const buildExportAuditFilters = (query: z.infer<typeof auditLogExportQuerySchema>) => {
  const filters: TExportAuditFilters = {};
  for (const [field, val] of Object.entries(query)) {
    if (
      !OMITTED_EXPORT_AUDIT_FIELDS.has(field) &&
      val !== undefined &&
      (!Array.isArray(val) || val.length > 0) &&
      (typeof val !== "object" || Array.isArray(val) || Object.keys(val).length > 0)
    ) {
      const targetKey = field === "actor" ? "actorId" : field;
      Object.assign(filters, { [targetKey]: val });
    }
  }
  return filters;
};

const toAuditLogReadFilter = (
  query: z.infer<typeof auditLogFilterQuerySchema>,
  startDate: string,
  endDate: string
) => ({
  projectId: query.projectId,
  environment: query.environment,
  secretPath: query.secretPath,
  secretKey: query.secretKey,
  eventType: query.eventType,
  eventClass: query.eventClass,
  userAgentType: query.userAgentType,
  eventMetadata: query.eventMetadata,
  certificate: query.certificate,
  auditLogActorId: query.actor,
  actorType: query.actorType,
  startDate,
  endDate
});

const auditLogListQuerySchema = z
  .object({
    ...auditLogFilterFields,
    offset: z.coerce.number().default(0).describe(AUDIT_LOGS.EXPORT.offset),
    limit: z.coerce.number().max(1000).default(20).describe(AUDIT_LOGS.EXPORT.limit)
  })
  .superRefine(withinAuditLogDateRange);

export const registerOrgRouter = async (server: FastifyZodProvider) => {
  server.route({
    method: "GET",
    url: "/:organizationId/integration-authorizations",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listOrganizationIntegrationAuthorizations",
      params: z.object({
        organizationId: z.string().trim()
      }),
      response: {
        200: z.object({
          authorizations: integrationAuthPubSchema.array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const authorizations = await server.services.integrationAuth.listOrgIntegrationAuth({
        actor: req.actor
      });

      return { authorizations };
    }
  });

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
      const auditLogSettings = await server.services.auditLogSettings.getOrgSettings({ actor: req.actor });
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
      const auditLogSettings = await server.services.auditLogSettings.updateOrgSettings({
        actor: req.actor,
        eventClasses: req.body.eventClasses
      });

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        orgId: req.actor.orgId,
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
      const startDate = req.query.startDate || getLastMidnightDateISO();
      const endDate = req.query.endDate || new Date().toISOString();
      const auditLogs = await server.services.auditLog.listAuditLogs({
        filter: {
          ...toAuditLogReadFilter(req.query, startDate, endDate),
          offset: req.query.offset,
          limit: req.query.limit
        },
        actor: req.actor
      });

      if (req.query.offset === 0) {
        await server.services.auditLog.createAuditLog({
          ...req.auditLogInfo,
          orgId: req.actor.orgId,
          projectId: req.query.projectId,
          event: {
            type: EventType.VIEW_AUDIT_LOGS,
            metadata: {}
          }
        });

        const distinctId = getTelemetryDistinctId(req);
        void server.services.telemetry
          .sendPostHogEvents({
            event: PostHogEventTypes.AuditLogsViewed,
            distinctId,
            organizationId: req.actor.orgId,
            dedup: {
              key: KeyStorePrefixes.TelemetryAuditLogsViewed(req.actor.orgId, distinctId),
              ttlSeconds: KeyStoreTtls.TelemetryAuditLogsViewedInSeconds
            },
            properties: {
              orgId: req.actor.orgId,
              projectId: req.query.projectId,
              resultCount: auditLogs.length,
              dateRangeStart: startDate,
              dateRangeEnd: endDate,
              actorType: req.actor.type
            }
          })
          .catch(() => {});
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
      description: `Count audit logs for an organization that match the same filters as the export. The count stops at ${AUDIT_LOG_MATCH_COUNT_CAP.toLocaleString("en-US")}.`,
      querystring: auditLogFilterQuerySchema,
      response: {
        200: z.object({
          count: z.number().describe(AUDIT_LOGS.COUNT.count),
          truncated: z.boolean().describe(AUDIT_LOGS.COUNT.truncated)
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const startDate = req.query.startDate || getLastMidnightDateISO();
      const endDate = req.query.endDate || new Date().toISOString();
      return server.services.auditLog.countAuditLogs({
        filter: toAuditLogReadFilter(req.query, startDate, endDate),
        actor: req.actor
      });
    }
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
      description: `Download audit logs for an organization that match the applied filters as a JSON or CSV file, up to ${AUDIT_LOG_EXPORT_MAX_ROWS.toLocaleString("en-US")} newest events. Limited to 5 requests per minute per IP on Infisical Cloud.`,
      querystring: auditLogExportQuerySchema,
      response: {
        200: z.any().describe(
          JSON.stringify({
            headers: {
              [AUDIT_LOG_EXPORT_COUNT_HEADER]: {
                description: AUDIT_LOGS.FILE_EXPORT.countHeader,
                type: "integer"
              },
              [AUDIT_LOG_EXPORT_TRUNCATED_HEADER]: {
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
      const startDate = req.query.startDate || getLastMidnightDateISO();
      const endDate = req.query.endDate || new Date().toISOString();
      const signal = getClientDisconnectSignal(reply);

      const result = await server.services.auditLog.exportAuditLogs({
        filter: toAuditLogReadFilter(req.query, startDate, endDate),
        format: req.query.format,
        actor: req.actor,
        signal
      });

      if (signal.aborted) {
        result.stream.destroy();
        return reply;
      }

      let auditRecorded = false;
      const recordExportAudit = (completed: boolean) => {
        if (auditRecorded || reply.raw.statusCode >= 400) return;
        auditRecorded = true;
        const filters = buildExportAuditFilters(req.query);
        void server.services.auditLog
          .createAuditLog({
            ...req.auditLogInfo,
            orgId: req.actor.orgId,
            projectId: req.query.projectId,
            event: {
              type: EventType.EXPORT_AUDIT_LOGS,
              metadata: {
                format: req.query.format,
                exportedCount: result.exportedCount,
                truncated: result.truncated,
                completed,
                startDate,
                endDate,
                ...(Object.keys(filters).length > 0 ? { filters } : {})
              }
            }
          })
          .catch(() => {});
      };

      reply.raw.once("finish", () => recordExportAudit(true));
      reply.raw.once("close", () => {
        if (reply.raw.headersSent) {
          recordExportAudit(reply.raw.writableFinished);
        }
      });

      addNoCacheHeaders(reply);
      reply.header("Content-Type", result.contentType);
      reply.header("Content-Disposition", `attachment; filename="${result.filename}"`);
      reply.header("X-Content-Type-Options", "nosniff");
      reply.header(AUDIT_LOG_EXPORT_COUNT_HEADER, String(result.exportedCount));
      reply.header(AUDIT_LOG_EXPORT_TRUNCATED_HEADER, String(result.truncated));
      reply.header(
        "Access-Control-Expose-Headers",
        `Content-Disposition, ${AUDIT_LOG_EXPORT_COUNT_HEADER}, ${AUDIT_LOG_EXPORT_TRUNCATED_HEADER}`
      );

      return reply.send(result.stream);
    }
  });

  server.route({
    method: "POST",
    url: "/audit-logs/generate-filter",
    config: {
      rateLimit: aiPromptLimit
    },
    schema: {
      operationId: "generateOrganizationAuditLogFilter",
      tags: [ApiDocsTags.AuditLogs],
      description: "Turn a question in plain English into an audit log filter, using the organization's AI model",
      body: z.object({
        prompt: z.string().trim().min(1).max(500).describe(AUDIT_LOGS.GENERATE_FILTER.prompt),
        projectId: z.string().trim().min(1).max(36).optional().describe(AUDIT_LOGS.GENERATE_FILTER.projectId),
        timezone: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .refine((timeZone) => {
            try {
              return Boolean(new Intl.DateTimeFormat("en-US", { timeZone }));
            } catch {
              return false;
            }
          }, "Unknown time zone")
          .default("UTC")
          .describe(AUDIT_LOGS.GENERATE_FILTER.timezone),
        currentFilters: z
          .object({
            property: z.string().trim().min(1).max(32),
            value: z.string().trim().min(1).max(500)
          })
          .array()
          .max(25)
          .default([])
          .describe(AUDIT_LOGS.GENERATE_FILTER.currentFilters)
      }),
      response: {
        200: z.object({
          filter: z
            .object({
              eventType: z.nativeEnum(EventType).array(),
              actorType: z.nativeEnum(ActorType).nullable(),
              actor: z.string().nullable(),
              userAgentType: z.nativeEnum(UserAgentType).nullable(),
              environment: z.string().nullable(),
              secretPath: z.string().nullable(),
              secretKey: z.string().nullable(),
              certificate: z.string().nullable(),
              startDate: z.string().datetime().nullable(),
              endDate: z.string().datetime().nullable()
            })
            .describe(AUDIT_LOGS.GENERATE_FILTER.filter),
          actorName: z.string().nullable().describe(AUDIT_LOGS.GENERATE_FILTER.actorName),
          relativeTimeRange: z.string().nullable().describe(AUDIT_LOGS.GENERATE_FILTER.relativeTimeRange),
          refinesCurrentSearch: z.boolean().describe(AUDIT_LOGS.GENERATE_FILTER.refinesCurrentSearch)
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => server.services.auditLogAiFilter.generateFilter(req.body, req.actor)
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
    handler: async (req) => {
      return server.services.auditLog.getAuditLogPostgresStorageStatus({
        actor: req.actor
      });
    }
  });

  server.route({
    method: "GET",
    url: "/:organizationId/users",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listOrganizationUsers",
      params: z.object({
        organizationId: z.string().trim()
      }),
      response: {
        200: z.object({
          users: OrgMembershipsSchema.merge(
            z.object({
              user: OrgMemberUserSchema
            })
          )
            .omit({ createdAt: true, updatedAt: true })
            .array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const users = await server.services.org.findAllOrgMembers({
        actor: req.actor,
        orgId: req.params.organizationId
      });
      return { users: users.map((el) => ({ ...el, status: el.status || OrgMembershipStatus.Accepted })) };
    }
  });

  server.route({
    method: "GET",
    url: "/:organizationId/user-access",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listOrganizationUserAccess",
      description:
        "List every user with access to the organization, through a direct membership, through groups, or both",
      params: z.object({
        organizationId: z.string().trim().uuid().describe(ORGANIZATIONS.LIST_USER_ACCESS.organizationId)
      }),
      response: {
        200: z.object({
          users: z
            .object({
              user: OrgMemberUserSchema.describe(ORGANIZATIONS.LIST_USER_ACCESS.user),
              membership: OrgMembershipsSchema.pick({
                id: true,
                role: true,
                roleId: true,
                status: true,
                inviteEmail: true,
                isActive: true,
                lastLoginAuthMethod: true,
                lastLoginTime: true
              })
                .nullable()
                .describe(ORGANIZATIONS.LIST_USER_ACCESS.membership),
              groups: OrgUserAccessGroupSchema.array().describe(ORGANIZATIONS.LIST_USER_ACCESS.groups)
            })
            .array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const users = await server.services.org.listOrgUserAccess({
        actor: req.actor,
        orgId: req.params.organizationId
      });
      return { users };
    }
  });

  server.route({
    method: "PATCH",
    url: "/:organizationId",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "updateOrganization",
      params: z.object({ organizationId: z.string().trim() }),
      body: z.object({
        name: GenericResourceNameSchema.optional(),
        slug: slugSchema({ max: 64 }).optional(),
        scimEnabled: z.boolean().optional(),
        defaultMembershipRoleSlug: slugSchema({ max: 64, field: "Default Membership Role" }).optional(),
        enforceMfa: z.boolean().optional(),
        allowedMfaMethods: z
          .nativeEnum(MfaMethod)
          .array()
          .min(1, "Select at least one MFA method")
          .max(3)
          .refine((methods) => new Set(methods).size === methods.length, "MFA methods must not repeat")
          .optional()
          .describe("Methods members may use to satisfy MFA while it is enforced"),
        allowSecretSharingOutsideOrganization: z.boolean().optional(),
        userTokenExpiration: z
          .string()
          .refine((val) => new RE2(/^\d+[mhdw]$/).test(val), "Must be a number followed by m, h, d, or w")
          .refine(
            (val) => {
              const numericPart = val.slice(0, -1);
              return parseInt(numericPart, 10) >= 1;
            },
            { message: "Duration value must be at least 1" }
          )
          .optional(),
        secretsProductEnabled: z.boolean().optional(),
        pkiProductEnabled: z.boolean().optional(),
        kmsProductEnabled: z.boolean().optional(),
        scannerProductEnabled: z.boolean().optional(),
        shareSecretsProductEnabled: z.boolean().optional(),
        maxSharedSecretLifetime: z
          .number()
          .min(300, "Max Shared Secret lifetime cannot be under 5 minutes")
          .max(2592000, "Max Shared Secret lifetime cannot exceed 30 days")
          .optional(),
        maxSharedSecretViewLimit: z
          .number()
          .min(1, "Max Shared Secret view count cannot be lower than 1")
          .max(1000, "Max Shared Secret view count cannot exceed 1000")
          .nullable()
          .optional(),
        blockDuplicateSecretSyncDestinations: z
          .boolean()
          .optional()
          .describe("Block duplicate secret sync destinations across the organization"),
        allowCrossProjectSecretSharing: z
          .boolean()
          .optional()
          .describe("Allow secret imports and references to target secrets in other projects within the organization"),
        requireGatewayPools: z
          .boolean()
          .optional()
          .describe(
            "Require resources in the organization to connect through a gateway pool instead of an individual gateway"
          ),
        mcpEnabled: z.boolean().optional().describe(ORGANIZATIONS.UPDATE.mcpEnabled),
        secretShareBrandConfig: z
          .object({
            primaryColor: z
              .string()
              .refine(
                (val) => !val || new RE2(/^#[0-9A-Fa-f]{6}$/).test(val),
                "Primary color must be a valid hex color (e.g., #FF5733)"
              )
              .optional()
              .or(z.literal("")),
            secondaryColor: z
              .string()
              .refine(
                (val) => !val || new RE2(/^#[0-9A-Fa-f]{6}$/).test(val),
                "Secondary color must be a valid hex color (e.g., #FF5733)"
              )
              .optional()
              .or(z.literal(""))
          })
          .nullable()
          .optional()
          .describe("Custom branding configuration for secret sharing pages")
      }),
      response: {
        200: z.object({
          message: z.string(),
          organization: sanitizedOrganizationSchema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      const organization = await server.services.org.updateOrg({
        actor: req.actor,
        orgId: req.params.organizationId,
        data: req.body
      });

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        orgId: req.actor.orgId,
        event: {
          type: EventType.UPDATE_ORG,
          metadata: req.body
        }
      });

      return {
        message: "Successfully updated organization",
        organization
      };
    }
  });

  server.route({
    method: "GET",
    url: "/:organizationId/groups",
    schema: {
      deprecated: true,
      operationId: "listOrganizationGroups",
      description: "Deprecated: Use GET /api/v1/organizations/memberships/groups instead.",
      params: z.object({
        organizationId: z.string().trim().describe(ORGANIZATIONS.LIST_GROUPS.organizationId)
      }),
      response: {
        200: z.object({
          groups: GroupsSchema.extend({
            role: z.string(),
            roleId: z.string().nullish(),
            customRole: OrgRolesSchema.pick({
              id: true,
              name: true,
              slug: true,
              permissions: true,
              description: true
            }).optional()
          }).array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const groups = await server.services.org.getOrgGroups({
        actor: req.actor,
        orgId: req.params.organizationId
      });

      return { groups };
    }
  });

  server.route({
    method: "GET",
    url: "/users/available",
    schema: {
      operationId: "listAvailableOrganizationUsers",
      response: {
        200: z.object({
          users: z
            .object({
              id: z.string().uuid(),
              username: z.string(),
              email: z.string().nullable().optional(),
              firstName: z.string().nullable().optional(),
              lastName: z.string().nullable().optional()
            })
            .array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { users } = await server.services.membershipUser.listAvailableUsers({
        actor: req.actor,
        scopeData: {
          orgId: req.actor.orgId,
          scope: AccessScope.Organization
        },
        data: {}
      });

      return { users };
    }
  });

  server.route({
    method: "GET",
    url: "/product-stats",
    config: {
      rateLimit: readLimit
    },
    schema: {
      hide: true,
      operationId: "getOrganizationProductStats",
      description: "Get aggregated product statistics for the organization",
      response: {
        200: z.object({
          secretManager: z.object({
            secretsCount: z.number(),
            environmentsCount: z.number(),
            projectsCount: z.number()
          }),
          certificateManager: z.object({
            certificatesCount: z.number(),
            certificateAuthoritiesCount: z.number(),
            signersCount: z.number()
          }),
          kms: z.object({
            keysCount: z.number(),
            clientsCount: z.number(),
            projectsCount: z.number()
          }),
          secretScanning: z.object({
            dataSourcesCount: z.number(),
            resourcesCount: z.number(),
            findingsCount: z.number().describe(ORGANIZATIONS.GET_PRODUCT_STATS.secretScanningFindingsCount),
            projectsCount: z.number()
          }),
          pam: z.object({
            accountsCount: z.number(),
            accountTemplatesCount: z.number(),
            foldersCount: z.number()
          }),
          agentVault: z.object({
            servicesCount: z.number(),
            skillsCount: z.number(),
            projectsCount: z.number()
          })
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      const stats = await server.services.orgProductStats.getOrgProductStats({
        actorOrgId: req.actor.orgId
      });
      return stats;
    }
  });

  // Makes every secret value in the organization searchable by value. The walk is chunked across
  // queued jobs, so this starts it and the status route reports how far it has got.
  server.route({
    method: "POST",
    url: "/secret-value-tracking",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      hide: true,
      operationId: "enableOrgWideSecretValueTracking",
      description: "Start the backfill that makes every secret value in the organization searchable",
      security: [{ bearerAuth: [] }],
      response: {
        200: z.object({ message: z.string() })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      const { projectsTotal } = await server.services.secretValueTracking.enableForOrg({ actor: req.actor });

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        orgId: req.actor.orgId,
        event: {
          type: EventType.ENABLE_ORG_WIDE_SECRET_VALUE_TRACKING,
          metadata: { projectsTotal }
        }
      });

      return { message: "Successfully started org-wide secret value tracking" };
    }
  });

  server.route({
    method: "GET",
    url: "/secret-value-tracking/status",
    config: {
      rateLimit: readLimit
    },
    schema: {
      hide: true,
      operationId: "getOrgWideSecretValueTrackingStatus",
      description: "Report progress of the org-wide secret value tracking backfill",
      security: [{ bearerAuth: [] }],
      response: {
        200: z.object({
          status: z.nativeEnum(JobState),
          message: z.string().optional(),
          projectsTotal: z.number(),
          projectsDone: z.number(),
          secretsProcessed: z.number()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => server.services.secretValueTracking.getOrgStatus({ actor: req.actor })
  });
};
