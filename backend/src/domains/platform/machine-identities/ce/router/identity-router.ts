import { z } from "zod";

import {
  IdentitiesSchema,
  IdentityOrgMembershipsSchema,
  OrgMembershipRole,
  OrgRolesSchema,
  ProjectType
} from "@app/db/schemas";
import { PostHogEventTypes } from "@app/domains/lib/telemetry";
import { EventType } from "@app/domains/platform/audit-log/ce/module";
import { ApiDocsTags, IDENTITIES, IDENTITIES_V2 } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { buildSearchZodSchema, SearchResourceOperators } from "@app/lib/search-resource/search";
import { OrderByDirection } from "@app/lib/types";
import { CharacterType, zodValidateCharacters } from "@app/lib/validator/validate-string";
import { identityCreationLimit, readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { auditSafeText } from "@app/server/lib/schemas";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";
import { SanitizedProjectSchema } from "@app/server/routes/sanitizedSchemas";

import { OrgIdentityOrderBy, OrgIdentitySearchOrderBy, SearchIdentitiesScope } from "../services/dependencies";
import { TMachineIdentitiesRouterDeps } from "./types";

// Forward slash is allowed although identity names are not constrained to match; kept so existing searches still run.
const searchText = zodValidateCharacters([
  CharacterType.AlphaNumeric,
  CharacterType.Spaces,
  CharacterType.Underscore,
  CharacterType.Hyphen,
  CharacterType.ForwardSlash
]);

const nameFilter = z.union([
  searchText(z.string().max(255), "Name"),
  z
    .object({
      [SearchResourceOperators.$eq]: searchText(z.string().max(255), "Name $eq"),
      [SearchResourceOperators.$contains]: searchText(z.string().max(255), "Name $contains"),
      [SearchResourceOperators.$in]: searchText(z.string().max(255), "Name $in").array()
    })
    .partial()
]);

// The v1 search never accepted $contains on role.
const v1RoleFilter = z.union([
  searchText(z.string().max(255), "Role"),
  z
    .object({
      [SearchResourceOperators.$eq]: searchText(z.string().max(255), "Role $eq"),
      [SearchResourceOperators.$in]: searchText(z.string().max(255), "Role $in").array()
    })
    .partial()
]);

const v2RoleFilter = z.union([
  searchText(z.string().max(255), "Role"),
  z
    .object({
      [SearchResourceOperators.$eq]: searchText(z.string().max(255), "Role $eq"),
      [SearchResourceOperators.$contains]: searchText(z.string().max(255), "Role $contains"),
      [SearchResourceOperators.$in]: searchText(z.string().max(255), "Role $in").array()
    })
    .partial()
]);

const metadataSchema = z.object({ key: z.string().trim().min(1), value: z.string().trim().min(1) });

const customRoleSchema = OrgRolesSchema.pick({
  id: true,
  name: true,
  slug: true,
  permissions: true,
  description: true
});

// Mounted at /api/v1/identities. DELETE /:identityId is served by membershipIdentityService.deleteIdentity: it also
// removes a parent org's identity from a sub-org, which runs the legacy project access revocation.
export const registerIdentityRouter = async (
  server: FastifyZodProvider,
  { identityService, auditLogRecorderService, telemetry }: TMachineIdentitiesRouterDeps
) => {
  server.route({
    method: "POST",
    url: "/",
    config: {
      rateLimit: identityCreationLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      hide: false,
      operationId: "createMachineIdentity",
      tags: [ApiDocsTags.Identities],
      description: "Create machine identity",
      security: [{ bearerAuth: [] }],
      body: z.object({
        name: auditSafeText(z.string().trim().max(255)).describe(IDENTITIES.CREATE.name),
        organizationId: z.string().trim().describe(IDENTITIES.CREATE.organizationId),
        role: z.string().trim().min(1).default(OrgMembershipRole.NoAccess).describe(IDENTITIES.CREATE.role),
        hasDeleteProtection: z.boolean().default(false).describe(IDENTITIES.CREATE.hasDeleteProtection),
        metadata: metadataSchema.array().optional()
      }),
      response: {
        200: z.object({
          identity: IdentitiesSchema.extend({
            authMethods: z.array(z.string()),
            metadata: z.object({ id: z.string(), key: z.string(), value: z.string() }).array()
          })
        })
      }
    },
    handler: async (req) => {
      const identity = await identityService.createOrgIdentityMembership({
        actor: req.actor,
        orgId: req.body.organizationId,
        name: req.body.name,
        role: req.body.role,
        hasDeleteProtection: req.body.hasDeleteProtection,
        metadata: req.body.metadata
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.CREATE_IDENTITY,
          metadata: {
            name: identity.name,
            hasDeleteProtection: identity.hasDeleteProtection,
            identityId: identity.id
          }
        }
      });
      telemetry.record(req, {
        event: PostHogEventTypes.MachineIdentityCreated,
        organizationId: req.actor.org.id,
        properties: {
          orgId: req.body.organizationId,
          name: identity.name,
          hasDeleteProtection: identity.hasDeleteProtection,
          identityId: identity.id
        }
      });

      return { identity };
    }
  });

  server.route({
    method: "PATCH",
    url: "/:identityId",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      hide: false,
      operationId: "updateMachineIdentity",
      tags: [ApiDocsTags.Identities],
      description: "Update machine identity",
      security: [{ bearerAuth: [] }],
      params: z.object({
        identityId: z.string().describe(IDENTITIES.UPDATE.identityId)
      }),
      body: z.object({
        name: z.string().trim().max(255).optional().describe(IDENTITIES.UPDATE.name),
        role: z.string().trim().min(1).optional().describe(IDENTITIES.UPDATE.role),
        hasDeleteProtection: z.boolean().optional().describe(IDENTITIES.UPDATE.hasDeleteProtection),
        metadata: metadataSchema.array().optional()
      }),
      response: {
        200: z.object({
          identity: IdentitiesSchema.extend({
            metadata: z.object({ id: z.string(), key: z.string(), value: z.string() }).array()
          })
        })
      }
    },
    handler: async (req) => {
      const identity = await identityService.updateOrgIdentityMembership({
        actor: req.actor,
        identityId: req.params.identityId,
        ...req.body
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.UPDATE_IDENTITY,
          metadata: {
            name: identity.name,
            hasDeleteProtection: identity.hasDeleteProtection,
            identityId: identity.id
          }
        }
      });
      telemetry.record(req, {
        event: PostHogEventTypes.MachineIdentityUpdated,
        organizationId: identity.orgId,
        properties: {
          identityId: identity.id,
          orgId: identity.orgId,
          name: identity.name,
          hasDeleteProtection: identity.hasDeleteProtection
        }
      });

      return { identity };
    }
  });

  server.route({
    method: "GET",
    url: "/:identityId",
    config: {
      rateLimit: readLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    schema: {
      hide: false,
      operationId: "getMachineIdentityById",
      tags: [ApiDocsTags.Identities],
      description: "Get a machine identity by id",
      security: [{ bearerAuth: [] }],
      params: z.object({
        identityId: z.string().describe(IDENTITIES.GET_BY_ID.identityId)
      }),
      response: {
        200: z.object({
          identity: IdentityOrgMembershipsSchema.extend({
            metadata: z
              .object({
                id: z.string().trim().min(1),
                key: z.string().trim().min(1),
                value: z.string().trim().min(1)
              })
              .array()
              .optional(),
            customRole: customRoleSchema.optional(),
            identity: IdentitiesSchema.pick({ name: true, id: true, hasDeleteProtection: true, orgId: true }).extend({
              authMethods: z.array(z.string()),
              activeLockoutAuthMethods: z.array(z.string())
            })
          })
        })
      }
    },
    handler: async (req) => {
      const identity = await identityService.getOrgIdentityMembership({
        actor: req.actor,
        identityId: req.params.identityId
      });
      return { identity };
    }
  });

  server.route({
    method: "GET",
    url: "/",
    config: {
      rateLimit: readLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    schema: {
      hide: false,
      operationId: "listMachineIdentities",
      tags: [ApiDocsTags.Identities],
      description: "List machine identities",
      security: [{ bearerAuth: [] }],
      querystring: z.object({
        orgId: z.string().describe(IDENTITIES.LIST.orgId)
      }),
      response: {
        200: z.object({
          identities: IdentityOrgMembershipsSchema.extend({
            customRole: customRoleSchema.optional(),
            identity: IdentitiesSchema.pick({ name: true, id: true, hasDeleteProtection: true }).extend({
              authMethods: z.array(z.string())
            })
          }).array(),
          totalCount: z.number()
        })
      }
    },
    handler: async (req) => {
      const { identityMemberships, totalCount } = await identityService.listOrgIdentityMemberships({
        actor: req.actor,
        orgId: req.query.orgId
      });
      return { identities: identityMemberships, totalCount };
    }
  });

  server.route({
    method: "POST",
    url: "/search",
    config: {
      rateLimit: readLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    schema: {
      hide: false,
      operationId: "searchMachineIdentities",
      tags: [ApiDocsTags.Identities],
      description: "Search machine identities",
      security: [{ bearerAuth: [] }],
      body: z.object({
        orderBy: z
          .nativeEnum(OrgIdentityOrderBy)
          .default(OrgIdentityOrderBy.Name)
          .describe(IDENTITIES.SEARCH.orderBy)
          .optional(),
        orderDirection: z
          .nativeEnum(OrderByDirection)
          .default(OrderByDirection.ASC)
          .describe(IDENTITIES.SEARCH.orderDirection)
          .optional(),
        limit: z.number().max(100).default(50).describe(IDENTITIES.SEARCH.limit),
        offset: z.number().default(0).describe(IDENTITIES.SEARCH.offset),
        search: buildSearchZodSchema(
          z
            .object({
              name: nameFilter.describe(IDENTITIES.SEARCH.search.name),
              role: v1RoleFilter.describe(IDENTITIES.SEARCH.search.role)
            })
            .describe(IDENTITIES.SEARCH.search.desc)
            .partial()
        )
      }),
      response: {
        200: z.object({
          identities: IdentityOrgMembershipsSchema.extend({
            customRole: customRoleSchema.optional(),
            identity: IdentitiesSchema.pick({ name: true, id: true, hasDeleteProtection: true, orgId: true }).extend({
              authMethods: z.array(z.string()),
              activeLockoutAuthMethods: z.array(z.string())
            })
          }).array(),
          totalCount: z.number()
        })
      }
    },
    handler: async (req) => {
      const { identityMemberships, totalCount } = await identityService.searchOrgIdentityMemberships({
        actor: req.actor,
        searchFilter: req.body.search,
        limit: req.body.limit,
        offset: req.body.offset,
        orderBy: req.body.orderBy,
        orderDirection: req.body.orderDirection
      });
      return { identities: identityMemberships, totalCount };
    }
  });

  server.route({
    method: "GET",
    url: "/:identityId/identity-memberships",
    config: {
      rateLimit: readLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    schema: {
      operationId: "getMachineIdentityMemberships",
      description: "List project memberships that machine identity with id is part of",
      security: [{ bearerAuth: [] }],
      params: z.object({
        identityId: z.string().describe(IDENTITIES.LIST_PROJECT_MEMBERSHIPS.identityId)
      }),
      querystring: z.object({
        limit: z.coerce.number().int().min(1).max(100).optional().describe(IDENTITIES.LIST_PROJECT_MEMBERSHIPS.limit),
        offset: z.coerce.number().int().min(0).default(0).describe(IDENTITIES.LIST_PROJECT_MEMBERSHIPS.offset),
        search: z.string().trim().max(255).optional().describe(IDENTITIES.LIST_PROJECT_MEMBERSHIPS.search),
        orderDirection: z
          .nativeEnum(OrderByDirection)
          .default(OrderByDirection.ASC)
          .describe(IDENTITIES.LIST_PROJECT_MEMBERSHIPS.orderDirection),
        excludeProjectType: z
          .nativeEnum(ProjectType)
          .optional()
          .describe(IDENTITIES.LIST_PROJECT_MEMBERSHIPS.excludeProjectType)
      }),
      response: {
        200: z.object({
          totalCount: z.number().describe(IDENTITIES.LIST_PROJECT_MEMBERSHIPS.totalCount),
          identityMemberships: z.array(
            z.object({
              id: z.string(),
              identityId: z.string(),
              createdAt: z.date(),
              updatedAt: z.date(),
              roles: z.array(
                z.object({
                  id: z.string(),
                  role: z.string(),
                  customRoleId: z.string().optional().nullable(),
                  customRoleName: z.string().optional().nullable(),
                  customRoleSlug: z.string().optional().nullable(),
                  isTemporary: z.boolean(),
                  temporaryMode: z.string().optional().nullable(),
                  temporaryRange: z.string().nullable().optional(),
                  temporaryAccessStartTime: z.date().nullable().optional(),
                  temporaryAccessEndTime: z.date().nullable().optional()
                })
              ),
              identity: IdentitiesSchema.pick({ name: true, id: true, hasDeleteProtection: true }).extend({
                authMethods: z.array(z.string())
              }),
              project: SanitizedProjectSchema.pick({ name: true, id: true, type: true })
            })
          )
        })
      }
    },
    handler: async (req) =>
      identityService.listIdentityProjectMemberships({
        actor: req.actor,
        identityId: req.params.identityId,
        ...req.query
      })
  });

  server.route({
    method: "GET",
    url: "/details",
    config: {
      rateLimit: readLimit
    },
    schema: {
      hide: false,
      operationId: "getMachineIdentityDetails",
      tags: [ApiDocsTags.Identities],
      description:
        "Get details for the calling machine identity, including the organization it belongs to. Called with the identity's own access token.",
      security: [{ bearerAuth: [] }],
      response: {
        200: z.object({
          identityDetails: z.object({
            organization: z.object({
              id: z.string(),
              name: z.string(),
              slug: z.string()
            })
          })
        })
      }
    },
    onRequest: verifyAuth([AuthMode.IDENTITY_ACCESS_TOKEN], { requireOrg: false }),
    handler: async (req) => {
      const organization = await identityService.getIdentityRootOrg(req.actor.principal.id);
      return { identityDetails: { organization: organization as NonNullable<typeof organization> } };
    }
  });
};

const roleSchema = z.object({
  id: z.string(),
  role: z.string(),
  customRoleId: z.string().nullable().optional(),
  customRoleName: z.string().nullable().optional(),
  customRoleSlug: z.string().nullable().optional(),
  customRoleDescription: z.string().nullable().optional(),
  isTemporary: z.boolean(),
  temporaryMode: z.string().nullable().optional(),
  temporaryRange: z.string().nullable().optional(),
  temporaryAccessStartTime: z.date().nullable().optional(),
  temporaryAccessEndTime: z.date().nullable().optional()
});

const identityMembershipResponseSchema = z.object({
  id: z.string(),
  identityId: z.string(),
  scope: z.nativeEnum(SearchIdentitiesScope),
  orgId: z.string(),
  projectId: z.string().nullable().optional(),
  project: z
    .object({
      id: z.string(),
      name: z.string(),
      slug: z.string(),
      type: z.string()
    })
    .nullable()
    .optional(),
  createdAt: z.date(),
  updatedAt: z.date(),
  lastLoginAuthMethod: z.string().nullable().optional(),
  lastLoginTime: z.date().nullable().optional(),
  roles: z.array(roleSchema),
  identity: IdentitiesSchema.pick({ name: true, id: true, hasDeleteProtection: true, orgId: true }).extend({
    authMethods: z.array(z.string()),
    activeLockoutAuthMethods: z.array(z.string())
  })
});

// Mounted at /api/v2/identities.
export const registerIdentityV2Router = async (
  server: FastifyZodProvider,
  { identityService }: TMachineIdentitiesRouterDeps
) => {
  server.route({
    method: "POST",
    url: "/search",
    config: {
      rateLimit: readLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    schema: {
      hide: false,
      operationId: "searchMachineIdentitiesV2",
      tags: [ApiDocsTags.Identities],
      description:
        "Search machine identities across organization and/or project scopes. Returns identities the caller has access to, each annotated with all roles assigned to that membership.",
      security: [{ bearerAuth: [] }],
      body: z.object({
        scope: z
          .array(z.nativeEnum(SearchIdentitiesScope))
          .min(1)
          .default([SearchIdentitiesScope.OrganizationScope])
          .describe(IDENTITIES_V2.SEARCH.scope)
          .optional(),
        orderBy: z
          .nativeEnum(OrgIdentitySearchOrderBy)
          .default(OrgIdentitySearchOrderBy.Name)
          .describe(IDENTITIES_V2.SEARCH.orderBy)
          .optional(),
        orderDirection: z
          .nativeEnum(OrderByDirection)
          .default(OrderByDirection.ASC)
          .describe(IDENTITIES_V2.SEARCH.orderDirection)
          .optional(),
        limit: z.number().int().min(1).max(100).default(50).describe(IDENTITIES_V2.SEARCH.limit),
        offset: z.number().int().min(0).default(0).describe(IDENTITIES_V2.SEARCH.offset),
        search: buildSearchZodSchema(
          z
            .object({
              name: nameFilter.describe(IDENTITIES_V2.SEARCH.search.name),
              role: v2RoleFilter.describe(IDENTITIES_V2.SEARCH.search.role)
            })
            .describe(IDENTITIES_V2.SEARCH.search.desc)
            .partial()
        )
      }),
      response: {
        200: z.object({
          identities: identityMembershipResponseSchema.array(),
          totalCount: z.number()
        })
      }
    },
    handler: async (req) => {
      const { identityMemberships, totalCount } = await identityService.searchIdentities({
        actor: req.actor,
        searchFilter: req.body.search,
        scope: req.body.scope ?? [SearchIdentitiesScope.OrganizationScope],
        limit: req.body.limit,
        offset: req.body.offset,
        orderBy: req.body.orderBy,
        orderDirection: req.body.orderDirection
      });
      return { identities: identityMemberships, totalCount };
    }
  });

  server.route({
    method: "POST",
    url: "/search/count",
    config: {
      rateLimit: readLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    schema: {
      hide: false,
      operationId: "countMachineIdentitiesV2",
      tags: [ApiDocsTags.Identities],
      description:
        "Return per-scope counts of machine identities matching the given search filter. The response contains a count for every scope passed in the request body (zero when the caller has no access to that scope).",
      security: [{ bearerAuth: [] }],
      body: z.object({
        scope: z
          .array(z.nativeEnum(SearchIdentitiesScope))
          .min(1)
          .default([SearchIdentitiesScope.OrganizationScope, SearchIdentitiesScope.ProjectScope])
          .describe(IDENTITIES_V2.SEARCH_COUNT.scope),
        search: buildSearchZodSchema(
          z
            .object({
              name: nameFilter.describe(IDENTITIES_V2.SEARCH_COUNT.search.name),
              role: v2RoleFilter.describe(IDENTITIES_V2.SEARCH_COUNT.search.role)
            })
            .describe(IDENTITIES_V2.SEARCH_COUNT.search.desc)
            .partial()
        )
      }),
      response: {
        200: z.object({
          counts: z.object({
            organization: z.number().optional(),
            project: z.number().optional()
          })
        })
      }
    },
    handler: async (req) => {
      const counts = await identityService.countIdentities({
        actor: req.actor,
        searchFilter: req.body.search,
        scope: req.body.scope
      });
      return { counts };
    }
  });
};
