import { z } from "zod";

import { IdentitiesSchema, IdentityOrgMembershipsSchema, OrgRolesSchema, ProjectType } from "@app/db/schemas";
import { ApiDocsTags, IDENTITIES, IDENTITIES_V2, ORGANIZATIONS } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { buildSearchZodSchema, SearchResourceOperators } from "@app/lib/search-resource/search";
import { OrderByDirection } from "@app/lib/types";
import { CharacterType, zodValidateCharacters } from "@app/lib/validator/validate-string";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";
import { SanitizedProjectSchema } from "@app/server/routes/sanitizedSchemas";

import {
  OrgIdentityOrderBy,
  OrgIdentitySearchOrderBy,
  SearchIdentitiesScope
} from "../services/identity-listings/types";
import { TIdentityListingRouterDeps } from "./types";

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

const customRoleSchema = OrgRolesSchema.pick({
  id: true,
  name: true,
  slug: true,
  permissions: true,
  description: true
});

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
  identity: IdentitiesSchema.pick({
    name: true,
    id: true,
    hasDeleteProtection: true,
    isDisabled: true,
    orgId: true
  }).extend({
    authMethods: z.array(z.string()),
    activeLockoutAuthMethods: z.array(z.string())
  })
});

// Mounted at /api/v1/identities, beside Machine Identities' own routes there.
export const registerIdentityListingRouter = async (
  server: FastifyZodProvider,
  { identityListingService }: TIdentityListingRouterDeps
) => {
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
            identity: IdentitiesSchema.pick({
              name: true,
              id: true,
              hasDeleteProtection: true,
              isDisabled: true,
              orgId: true
            }).extend({
              authMethods: z.array(z.string()),
              activeLockoutAuthMethods: z.array(z.string())
            })
          })
        })
      }
    },
    handler: async (req) => {
      const identity = await identityListingService.getOrgIdentityMembership({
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
            identity: IdentitiesSchema.pick({
              name: true,
              id: true,
              hasDeleteProtection: true,
              isDisabled: true
            }).extend({
              authMethods: z.array(z.string())
            })
          }).array(),
          totalCount: z.number()
        })
      }
    },
    handler: async (req) => {
      const { identityMemberships, totalCount } = await identityListingService.listOrgIdentityMemberships({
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
            identity: IdentitiesSchema.pick({
              name: true,
              id: true,
              hasDeleteProtection: true,
              isDisabled: true,
              orgId: true
            }).extend({
              authMethods: z.array(z.string()),
              activeLockoutAuthMethods: z.array(z.string())
            })
          }).array(),
          totalCount: z.number()
        })
      }
    },
    handler: async (req) => {
      const { identityMemberships, totalCount } = await identityListingService.searchOrgIdentityMemberships({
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
              identity: IdentitiesSchema.pick({
                name: true,
                id: true,
                hasDeleteProtection: true,
                isDisabled: true
              }).extend({
                authMethods: z.array(z.string())
              }),
              project: SanitizedProjectSchema.pick({ name: true, id: true, type: true })
            })
          )
        })
      }
    },
    handler: async (req) =>
      identityListingService.listIdentityProjectMemberships({
        actor: req.actor,
        identityId: req.params.identityId,
        ...req.query
      })
  });
};

// Mounted at /api/v2/identities.
export const registerIdentityListingV2Router = async (
  server: FastifyZodProvider,
  { identityListingService }: TIdentityListingRouterDeps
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
      const { identityMemberships, totalCount } = await identityListingService.searchIdentities({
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
      const counts = await identityListingService.countIdentities({
        actor: req.actor,
        searchFilter: req.body.search,
        scope: req.body.scope
      });
      return { counts };
    }
  });
};

// Mounted at /api/v2/organizations.
export const registerOrgIdentityMembershipsRouter = async (
  server: FastifyZodProvider,
  { identityListingService }: TIdentityListingRouterDeps
) => {
  server.route({
    method: "GET",
    url: "/:orgId/identity-memberships",
    config: {
      rateLimit: readLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    schema: {
      hide: false,
      operationId: "listOrgIdentityMemberships",
      tags: [ApiDocsTags.Organizations],
      description: "Return organization identity memberships",
      security: [{ bearerAuth: [] }],
      params: z.object({
        orgId: z.string().trim().describe(ORGANIZATIONS.LIST_IDENTITY_MEMBERSHIPS.orgId)
      }),
      querystring: z.object({
        offset: z.coerce.number().min(0).default(0).describe(ORGANIZATIONS.LIST_IDENTITY_MEMBERSHIPS.offset).optional(),
        limit: z.coerce
          .number()
          .min(1)
          // Until the add-identity-to-project modal pages with a combobox.
          .max(20000)
          .default(100)
          .describe(ORGANIZATIONS.LIST_IDENTITY_MEMBERSHIPS.limit)
          .optional(),
        orderBy: z
          .nativeEnum(OrgIdentityOrderBy)
          .default(OrgIdentityOrderBy.Name)
          .describe(ORGANIZATIONS.LIST_IDENTITY_MEMBERSHIPS.orderBy)
          .optional(),
        orderDirection: z
          .nativeEnum(OrderByDirection)
          .default(OrderByDirection.ASC)
          .describe(ORGANIZATIONS.LIST_IDENTITY_MEMBERSHIPS.orderDirection)
          .optional(),
        search: z.string().trim().describe(ORGANIZATIONS.LIST_IDENTITY_MEMBERSHIPS.search).optional()
      }),
      response: {
        200: z.object({
          identityMemberships: IdentityOrgMembershipsSchema.merge(
            z.object({
              customRole: OrgRolesSchema.pick({
                id: true,
                name: true,
                slug: true,
                permissions: true,
                description: true
              }).optional(),
              identity: IdentitiesSchema.pick({ name: true, id: true, orgId: true }).extend({
                authMethods: z.array(z.string())
              })
            })
          ).array(),
          totalCount: z.number()
        })
      }
    },
    handler: async (req) =>
      identityListingService.listOrgIdentityMemberships({
        actor: req.actor,
        orgId: req.params.orgId,
        limit: req.query.limit,
        offset: req.query.offset,
        orderBy: req.query.orderBy,
        orderDirection: req.query.orderDirection,
        search: req.query.search
      })
  });
};
