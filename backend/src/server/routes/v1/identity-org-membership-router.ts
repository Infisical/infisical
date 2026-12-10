import { z } from "zod";

import { AccessScope, IdentitiesSchema, TemporaryPermissionMode } from "@app/db/schemas";
import { EventType } from "@app/ee/services/audit-log/audit-log-types";
import { ApiDocsTags, ORG_IDENTITY_MEMBERSHIP } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { ms } from "@app/lib/ms";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

const sanitizedOrgIdentityMembershipSchema = z.object({
  id: z.string().uuid(),
  orgId: z.string(),
  identityId: z.string().uuid(),
  createdAt: z.date(),
  updatedAt: z.date()
});

type TRoleDocs =
  | typeof ORG_IDENTITY_MEMBERSHIP.CREATE_IDENTITY_MEMBERSHIP.roles
  | typeof ORG_IDENTITY_MEMBERSHIP.UPDATE_IDENTITY_MEMBERSHIP.roles;

const orgIdentityMembershipRolesSchema = (docs: TRoleDocs) =>
  z
    .array(
      z.union([
        z.object({
          role: z.string().trim().min(1).max(64).describe(docs.role),
          isTemporary: z.literal(false).default(false).describe(docs.isTemporary)
        }),
        z.object({
          role: z.string().trim().min(1).max(64).describe(docs.role),
          isTemporary: z.literal(true).describe(docs.isTemporary),
          temporaryMode: z.nativeEnum(TemporaryPermissionMode).describe(docs.temporaryMode),
          temporaryRange: z
            .string()
            .trim()
            .max(64)
            .refine((val) => ms(val) > 0, "Temporary range must be a positive number")
            .describe(docs.temporaryRange),
          temporaryAccessStartTime: z.string().datetime().describe(docs.temporaryAccessStartTime)
        })
      ])
    )
    .min(1)
    .describe(docs.description);

const orgIdentityMembershipDetailSchema = z.object({
  id: z.string(),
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
    orgId: true,
    projectId: true
  }).extend({
    orgId: z.string().describe(ORG_IDENTITY_MEMBERSHIP.IDENTITY_MEMBERSHIP.identityOrgId),
    authMethods: z.array(z.string()),
    activeLockoutAuthMethods: z.array(z.string())
  })
});

export const registerIdentityOrgMembershipRouter = async (server: FastifyZodProvider) => {
  server.route({
    method: "POST",
    url: "/identity-memberships/:identityId",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      hide: false,
      operationId: "createOrganizationIdentityMembership",
      tags: [ApiDocsTags.OrgIdentityMembership],
      description:
        "Link a machine identity from the root organization into the organization the token is scoped to, with the given roles. Only works in a sub-organization.",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        identityId: z.string().uuid().describe(ORG_IDENTITY_MEMBERSHIP.CREATE_IDENTITY_MEMBERSHIP.identityId)
      }),
      body: z.object({
        roles: orgIdentityMembershipRolesSchema(ORG_IDENTITY_MEMBERSHIP.CREATE_IDENTITY_MEMBERSHIP.roles)
      }),
      response: {
        200: z.object({
          identityMembership: sanitizedOrgIdentityMembershipSchema
        })
      }
    },
    handler: async (req) => {
      const { membership } = await server.services.membershipIdentity.createMembership({
        actor: req.actor,
        scopeData: {
          scope: AccessScope.Organization,
          orgId: req.actor.orgId
        },
        data: {
          identityId: req.params.identityId,
          roles: req.body.roles
        }
      });

      await server.services.auditLog.createAuditLog({
        orgId: req.actor.orgId,
        ...req.auditLogInfo,
        event: {
          type: EventType.CREATE_IDENTITY_ORG_MEMBERSHIP,
          metadata: {
            identityId: req.params.identityId,
            roles: req.body.roles
          }
        }
      });

      return {
        identityMembership: {
          ...membership,
          identityId: req.params.identityId,
          orgId: req.actor.orgId
        }
      };
    }
  });

  server.route({
    method: "PATCH",
    url: "/identity-memberships/:identityId",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      hide: false,
      operationId: "updateOrganizationIdentityMembership",
      tags: [ApiDocsTags.OrgIdentityMembership],
      description: "Replace the roles of a machine identity in the organization the token is scoped to.",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        identityId: z.string().uuid().describe(ORG_IDENTITY_MEMBERSHIP.UPDATE_IDENTITY_MEMBERSHIP.identityId)
      }),
      body: z.object({
        roles: orgIdentityMembershipRolesSchema(ORG_IDENTITY_MEMBERSHIP.UPDATE_IDENTITY_MEMBERSHIP.roles)
      }),
      response: {
        200: z.object({
          identityMembership: sanitizedOrgIdentityMembershipSchema
        })
      }
    },
    handler: async (req) => {
      const { membership } = await server.services.membershipIdentity.updateMembership({
        actor: req.actor,
        scopeData: {
          scope: AccessScope.Organization,
          orgId: req.actor.orgId
        },
        selector: {
          identityId: req.params.identityId
        },
        data: {
          roles: req.body.roles
        }
      });

      await server.services.auditLog.createAuditLog({
        orgId: req.actor.orgId,
        ...req.auditLogInfo,
        event: {
          type: EventType.UPDATE_IDENTITY_ORG_MEMBERSHIP,
          metadata: {
            identityId: req.params.identityId,
            roles: req.body.roles
          }
        }
      });

      return {
        identityMembership: {
          ...membership,
          identityId: req.params.identityId,
          orgId: req.actor.orgId
        }
      };
    }
  });

  server.route({
    method: "DELETE",
    url: "/identity-memberships/:identityId",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      hide: false,
      operationId: "deleteOrganizationIdentityMembership",
      tags: [ApiDocsTags.OrgIdentityMembership],
      description:
        "Remove a linked machine identity from the organization the token is scoped to. Its access to the organization's projects is revoked.",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        identityId: z.string().uuid().describe(ORG_IDENTITY_MEMBERSHIP.DELETE_IDENTITY_MEMBERSHIP.identityId)
      }),
      response: {
        200: z.object({
          identityMembership: sanitizedOrgIdentityMembershipSchema
        })
      }
    },
    handler: async (req) => {
      const { membership } = await server.services.membershipIdentity.deleteMembership({
        actor: req.actor,
        scopeData: {
          scope: AccessScope.Organization,
          orgId: req.actor.orgId
        },
        selector: {
          identityId: req.params.identityId
        }
      });

      await server.services.auditLog.createAuditLog({
        orgId: req.actor.orgId,
        ...req.auditLogInfo,
        event: {
          type: EventType.DELETE_IDENTITY_ORG_MEMBERSHIP,
          metadata: {
            identityId: req.params.identityId
          }
        }
      });

      return {
        identityMembership: {
          ...membership,
          identityId: req.params.identityId,
          orgId: req.actor.orgId
        }
      };
    }
  });

  server.route({
    method: "GET",
    url: "/identity-memberships",
    config: {
      rateLimit: readLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    schema: {
      hide: false,
      operationId: "listOrganizationIdentityMemberships",
      tags: [ApiDocsTags.OrgIdentityMembership],
      description: "List the machine identities in the organization the token is scoped to, with their roles.",
      security: [
        {
          bearerAuth: []
        }
      ],
      querystring: z.object({
        offset: z.coerce
          .number()
          .int()
          .min(0)
          .default(0)
          .describe(ORG_IDENTITY_MEMBERSHIP.LIST_IDENTITY_MEMBERSHIPS.offset),
        limit: z.coerce
          .number()
          .int()
          .min(1)
          .max(100)
          .default(20)
          .describe(ORG_IDENTITY_MEMBERSHIP.LIST_IDENTITY_MEMBERSHIPS.limit),
        identityName: z
          .string()
          .trim()
          .max(255)
          .optional()
          .describe(ORG_IDENTITY_MEMBERSHIP.LIST_IDENTITY_MEMBERSHIPS.identityName),
        roles: z
          .string()
          .trim()
          .max(1000)
          .transform((val) => val.split(",").map((role) => role.trim()))
          .optional()
          .describe(ORG_IDENTITY_MEMBERSHIP.LIST_IDENTITY_MEMBERSHIPS.roles)
      }),
      response: {
        200: z.object({
          identityMemberships: orgIdentityMembershipDetailSchema.array(),
          totalCount: z.number()
        })
      }
    },
    handler: async (req) => {
      const { data: identityMemberships, totalCount } = await server.services.membershipIdentity.listMemberships({
        actor: req.actor,
        scopeData: {
          scope: AccessScope.Organization,
          orgId: req.actor.orgId
        },
        data: {
          offset: req.query.offset,
          limit: req.query.limit,
          identityName: req.query.identityName,
          roles: req.query.roles
        }
      });

      return { identityMemberships, totalCount };
    }
  });

  server.route({
    method: "GET",
    url: "/identity-memberships/:identityId",
    config: {
      rateLimit: readLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    schema: {
      hide: false,
      operationId: "getOrganizationIdentityMembershipById",
      tags: [ApiDocsTags.OrgIdentityMembership],
      description: "Get a machine identity's membership in the organization the token is scoped to, with its roles.",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        identityId: z.string().uuid().describe(ORG_IDENTITY_MEMBERSHIP.GET_IDENTITY_MEMBERSHIP_BY_ID.identityId)
      }),
      response: {
        200: z.object({
          identityMembership: orgIdentityMembershipDetailSchema
        })
      }
    },
    handler: async (req) => {
      const identityMembership = await server.services.membershipIdentity.getMembershipByIdentityId({
        actor: req.actor,
        scopeData: {
          scope: AccessScope.Organization,
          orgId: req.actor.orgId
        },
        selector: {
          identityId: req.params.identityId
        }
      });

      return { identityMembership };
    }
  });

  server.route({
    method: "GET",
    url: "/available-identities",
    config: {
      rateLimit: readLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    schema: {
      hide: false,
      operationId: "listAvailableOrganizationIdentities",
      tags: [ApiDocsTags.OrgIdentityMembership],
      description: "List available identities for org membership",
      security: [
        {
          bearerAuth: []
        }
      ],
      querystring: z.object({
        offset: z.coerce
          .number()
          .min(0)
          .default(0)
          .describe(ORG_IDENTITY_MEMBERSHIP.LIST_AVAILABLE_IDENTITIES.offset)
          .optional(),
        limit: z.coerce
          .number()
          .min(1)
          .max(100)
          .default(20)
          .describe(ORG_IDENTITY_MEMBERSHIP.LIST_AVAILABLE_IDENTITIES.limit)
          .optional(),
        identityName: z.string().describe(ORG_IDENTITY_MEMBERSHIP.LIST_AVAILABLE_IDENTITIES.identityName).optional()
      }),
      response: {
        200: z.object({
          identities: IdentitiesSchema.pick({ id: true, name: true }).array()
        })
      }
    },
    handler: async (req) => {
      const { identities } = await server.services.membershipIdentity.listAvailableIdentities({
        actor: req.actor,
        scopeData: {
          scope: AccessScope.Organization,
          orgId: req.actor.orgId
        },
        data: {
          offset: req.query.offset,
          limit: req.query.limit,
          identityName: req.query.identityName
        }
      });

      return { identities };
    }
  });
};
