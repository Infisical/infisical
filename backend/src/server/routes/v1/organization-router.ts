import RE2 from "re2";
import { z } from "zod";

import {
  AccessScope,
  AuditLogsSchema,
  GroupsSchema,
  IncidentContactsSchema,
  OrgMembershipsSchema,
  OrgMembershipStatus,
  OrgRolesSchema
} from "@app/db/schemas";
import { AuditLogEventClass } from "@app/ee/services/audit-log/audit-log-event-classes";
import {
  AuditLogSettingsResponseSchema,
  updateAuditLogSettingsBodySchema
} from "@app/ee/services/audit-log/audit-log-settings-schemas";
import { EventType, MAX_AUDIT_LOG_RANGE_MS, UserAgentType } from "@app/ee/services/audit-log/audit-log-types";
import { KeyStorePrefixes, KeyStoreTtls } from "@app/keystore/keystore";
import { ApiDocsTags, AUDIT_LOG_SETTINGS, AUDIT_LOGS, MCP_CONNECTIONS, ORGANIZATIONS } from "@app/lib/api-docs";
import { ActorType, AuthMode, MfaMethod } from "@app/lib/auth/actor-types";
import { getLastMidnightDateISO, removeTrailingSlash } from "@app/lib/fn";
import { JobState } from "@app/queue/queue-service";
import { aiPromptLimit, readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { GenericResourceNameSchema, slugSchema } from "@app/server/lib/schemas";
import { getTelemetryDistinctId } from "@app/server/lib/telemetry";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";
import { OrgWithSubOrgsSchema, sanitizedOrganizationSchema } from "@app/services/org/org-schema";
import { PostHogEventTypes } from "@app/services/telemetry/telemetry-types";

import { integrationAuthPubSchema, SanitizedUserSchema } from "../sanitizedSchemas";

const OrgMemberUserSchema = SanitizedUserSchema.pick({
  username: true,
  email: true,
  firstName: true,
  lastName: true,
  id: true
}).merge(z.object({ publicKey: z.string().nullable().optional(), superAdmin: z.boolean().nullish() }));

const McpConnectionSchema = z.object({
  id: z.string().uuid().describe(MCP_CONNECTIONS.CONNECTION.id),
  clientId: z.string().nullable().describe(MCP_CONNECTIONS.CONNECTION.clientId),
  clientName: z.string().describe(MCP_CONNECTIONS.CONNECTION.clientName),
  scopes: z.string().array().describe(MCP_CONNECTIONS.CONNECTION.scopes),
  createdAt: z.date().describe(MCP_CONNECTIONS.CONNECTION.createdAt),
  lastUsedAt: z.date().describe(MCP_CONNECTIONS.CONNECTION.lastUsedAt),
  isOrgMember: z.boolean().describe(MCP_CONNECTIONS.CONNECTION.isOrgMember),
  user: SanitizedUserSchema.pick({
    id: true,
    email: true,
    username: true,
    firstName: true,
    lastName: true
  }).describe(MCP_CONNECTIONS.CONNECTION.user)
});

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

export const registerOrgRouter = async (server: FastifyZodProvider) => {
  server.route({
    method: "GET",
    url: "/",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listOrganizations",
      response: {
        200: z.object({
          organizations: sanitizedOrganizationSchema
            .extend({
              orgAuthMethod: z.string(),
              userRole: z.string(),
              userJoinedAt: z.date()
            })
            .array()
        })
      }
    },
    // Not open to AuthMode.OAUTH: with no org in context nothing narrows the result, so a token issued
    // for one org would enumerate every org the user belongs to.
    onRequest: verifyAuth([AuthMode.JWT], { requireOrg: false }),
    handler: async (req) => {
      const organizations = await server.services.org.findAllOrganizationOfUser(req.actor.id);
      return { organizations };
    }
  });

  /**
   * List all organizations the user can access (root orgs) with their accessible sub-orgs (id, name, slug only).
   */
  server.route({
    method: "GET",
    url: "/accessible-with-sub-orgs",
    config: {
      rateLimit: readLimit,
      skipOrgBlocklistCheck: true
    },
    schema: {
      operationId: "listAccessibleOrganizationsWithSubOrgs",
      response: {
        200: z.object({
          organizations: OrgWithSubOrgsSchema.array()
        })
      }
    },
    // Not open to AuthMode.OAUTH: with no org in context nothing narrows the result, so a token issued
    // for one org would enumerate every org the user belongs to.
    onRequest: verifyAuth([AuthMode.JWT], { requireOrg: false }),
    handler: async (req) => {
      const organizations = await server.services.org.findAllAccessibleOrganizationsWithSubOrgs(req.actor.id);
      return { organizations };
    }
  });

  server.route({
    method: "GET",
    url: "/:organizationId",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "getOrganizationById",
      params: z.object({
        organizationId: z.string().trim()
      }),
      response: {
        200: z.object({
          organization: sanitizedOrganizationSchema.extend({
            pamProjectId: z.string().nullable()
          })
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      const organization = await server.services.org.findOrganizationById({
        actor: req.actor,
        orgId: req.params.organizationId
      });
      return { organization };
    }
  });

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
    url: "/mcp-connections",
    config: {
      rateLimit: readLimit
    },
    schema: {
      hide: true,
      operationId: "listOrganizationMcpConnections",
      description: "List the MCP clients members have authorized in the organization, most recently used first",
      security: [{ bearerAuth: [] }],
      querystring: z.object({
        offset: z.coerce.number().int().min(0).max(100_000).default(0).describe(MCP_CONNECTIONS.LIST.offset),
        limit: z.coerce.number().int().min(1).max(100).default(20).describe(MCP_CONNECTIONS.LIST.limit),
        search: z.string().trim().max(255).optional().describe(MCP_CONNECTIONS.LIST.search)
      }),
      response: {
        200: z.object({
          connections: McpConnectionSchema.array(),
          totalCount: z.number()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const { offset, limit, search } = req.query;
      return server.services.oauthClient.listMcpConnections({ actor: req.actor, offset, limit, search });
    }
  });

  server.route({
    method: "DELETE",
    url: "/mcp-connections/:connectionId",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      hide: true,
      operationId: "revokeOrganizationMcpConnection",
      description:
        "Revoke a member's MCP connection. The client's next tool call and its next token refresh fail, and the member has to authorize it again.",
      security: [{ bearerAuth: [] }],
      params: z.object({
        connectionId: z.string().trim().uuid().describe(MCP_CONNECTIONS.REVOKE.connectionId)
      }),
      response: {
        200: z.object({
          connection: McpConnectionSchema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const connection = await server.services.oauthClient.revokeMcpConnection({
        actor: req.actor,
        connectionId: req.params.connectionId
      });

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        orgId: req.actor.orgId,
        event: {
          type: EventType.REVOKE_MCP_CONNECTION,
          metadata: {
            connectionId: connection.id,
            memberUserId: connection.user.id,
            memberEmail: connection.user.email ?? null,
            memberUsername: connection.user.username,
            clientId: connection.clientId,
            clientName: connection.clientName
          }
        }
      });

      return { connection };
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
      querystring: z
        .object({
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
          eventMetadata: z
            .string()
            .optional()
            .transform((val) => {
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
            })
            .describe(AUDIT_LOGS.EXPORT.eventMetadata),
          startDate: z.string().datetime().optional().describe(AUDIT_LOGS.EXPORT.startDate),
          endDate: z.string().datetime().optional().describe(AUDIT_LOGS.EXPORT.endDate),
          offset: z.coerce.number().default(0).describe(AUDIT_LOGS.EXPORT.offset),
          limit: z.coerce.number().max(1000).default(20).describe(AUDIT_LOGS.EXPORT.limit),
          actor: z.string().optional().describe(AUDIT_LOGS.EXPORT.actor)
        })
        .superRefine((el, ctx) => {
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
        }),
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
      const auditLogs = await server.services.auditLog.listAuditLogs({
        filter: {
          ...req.query,
          endDate: req.query.endDate || new Date().toISOString(),
          projectId: req.query.projectId,
          startDate: req.query.startDate || getLastMidnightDateISO(),
          auditLogActorId: req.query.actor,
          actorType: req.query.actorType,
          eventType: req.query.eventType,
          eventClass: req.query.eventClass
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
              dateRangeStart: req.query.startDate || getLastMidnightDateISO(),
              dateRangeEnd: req.query.endDate || new Date().toISOString(),
              actorType: req.actor.type
            }
          })
          .catch(() => {});
      }

      return { auditLogs };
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
              startDate: z.string().datetime().nullable(),
              endDate: z.string().datetime().nullable()
            })
            .describe(AUDIT_LOGS.GENERATE_FILTER.filter),
          actorName: z.string().nullable().describe(AUDIT_LOGS.GENERATE_FILTER.actorName),
          relativeTimeRange: z.string().nullable().describe(AUDIT_LOGS.GENERATE_FILTER.relativeTimeRange),
          refinesCurrentSearch: z.boolean().describe(AUDIT_LOGS.GENERATE_FILTER.refinesCurrentSearch),
          notes: z.string().array().describe(AUDIT_LOGS.GENERATE_FILTER.notes)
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
    url: "/:organizationId/incidentContactOrg",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listOrganizationIncidentContacts",
      params: z.object({ organizationId: z.string().trim() }),
      response: {
        200: z.object({
          incidentContactsOrg: IncidentContactsSchema.array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const incidentContactsOrg = await req.server.services.org.findIncidentContacts(
        req.actor,
        req.params.organizationId
      );
      return { incidentContactsOrg };
    }
  });

  server.route({
    method: "POST",
    url: "/:organizationId/incidentContactOrg",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "createOrganizationIncidentContact",
      params: z.object({ organizationId: z.string().trim() }),
      body: z.object({ email: z.string().email().trim() }),
      response: {
        200: z.object({
          incidentContactsOrg: IncidentContactsSchema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      const incidentContactsOrg = await req.server.services.org.createIncidentContact(
        req.actor,
        req.params.organizationId,
        req.body.email
      );
      return { incidentContactsOrg };
    }
  });

  server.route({
    method: "DELETE",
    url: "/:organizationId/incidentContactOrg/:incidentContactId",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "deleteOrganizationIncidentContact",
      params: z.object({ organizationId: z.string().trim(), incidentContactId: z.string().trim() }),
      response: {
        200: z.object({
          incidentContactsOrg: IncidentContactsSchema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      const incidentContactsOrg = await req.server.services.org.deleteIncidentContact(
        req.actor,
        req.params.organizationId,
        req.params.incidentContactId
      );
      return { incidentContactsOrg };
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
    url: "/identities/available",
    schema: {
      operationId: "listAvailableOrganizationMachineIdentities",
      response: {
        200: z.object({
          identities: z
            .object({
              id: z.string().uuid(),
              name: z.string(),
              hasDeleteProtection: z.boolean()
            })
            .array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { identities } = await server.services.membershipIdentity.listAvailableIdentities({
        actor: req.actor,
        scopeData: {
          orgId: req.actor.orgId,
          scope: AccessScope.Organization
        },
        data: {}
      });

      return { identities };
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
