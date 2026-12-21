import { z } from "zod";

import { GroupsSchema, TemporaryPermissionMode } from "@app/db/schemas";
import { GroupMembershipOrderBy } from "@app/domains/platform/access-control/ce/module";
import { EventType } from "@app/domains/platform/audit-log-core/ce/module";
import { ApiDocsTags } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { ms } from "@app/lib/ms";
import { OrderByDirection } from "@app/lib/types";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { TOrgGroupMembershipRouterDeps } from "./types";

const orgGroupMembershipRoleSchema = z.object({
  id: z.string(),
  role: z.string(),
  customRoleId: z.string().optional().nullable(),
  customRoleName: z.string().optional().nullable(),
  customRoleSlug: z.string().optional().nullable(),
  isTemporary: z.boolean(),
  temporaryMode: z.string().optional().nullable(),
  temporaryRange: z.string().nullable().optional(),
  temporaryAccessStartTime: z.date().nullable().optional(),
  temporaryAccessEndTime: z.date().nullable().optional(),
  createdAt: z.date().optional(),
  updatedAt: z.date().optional()
});

const orgGroupMembershipSchema = z.object({
  id: z.string().uuid(),
  groupId: z.string().uuid(),
  group: GroupsSchema.pick({ id: true, name: true, slug: true }).extend({
    orgId: z.string().uuid().optional()
  }),
  roles: z.array(orgGroupMembershipRoleSchema),
  createdAt: z.date(),
  updatedAt: z.date()
});

// Mounted at /api/v1/organizations. Unlink (DELETE) stays in the legacy router, which runs its cleanup in one tx.
export const registerOrgGroupMembershipRouter = async (
  server: FastifyZodProvider,
  { orgGroupMembershipService, auditLogRecorderService }: TOrgGroupMembershipRouterDeps
) => {
  server.route({
    method: "GET",
    url: "/memberships/groups",
    config: {
      rateLimit: readLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    schema: {
      hide: false,
      operationId: "listOrganizationGroupMemberships",
      tags: [ApiDocsTags.Groups],
      description: "List organization group memberships",
      security: [{ bearerAuth: [] }],
      querystring: z.object({
        limit: z.coerce.number().min(1).max(100).default(100).optional(),
        offset: z.coerce.number().min(0).default(0).optional(),
        search: z.string().optional(),
        roles: z
          .union([z.string(), z.array(z.string())])
          .transform((v) => (typeof v === "string" ? [v] : v))
          .optional(),
        orderBy: z.nativeEnum(GroupMembershipOrderBy).optional(),
        orderDirection: z.nativeEnum(OrderByDirection).optional()
      }),
      response: {
        200: z.object({
          groupMemberships: z.array(orgGroupMembershipSchema),
          totalCount: z.number()
        })
      }
    },
    handler: async (req) => {
      const { memberships, totalCount } = await orgGroupMembershipService.listGroups({
        actor: req.actor,
        filter: {
          limit: req.query.limit,
          offset: req.query.offset,
          search: req.query.search,
          roles: req.query.roles,
          orderBy: req.query.orderBy,
          orderDirection: req.query.orderDirection
        }
      });

      return { groupMemberships: memberships, totalCount };
    }
  });

  server.route({
    method: "POST",
    url: "/memberships/groups/:groupId",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      hide: false,
      operationId: "createOrganizationGroupMembership",
      tags: [ApiDocsTags.Groups],
      description:
        "Create organization group membership (link group to current org). Sub-org only: links a parent-org group.",
      security: [{ bearerAuth: [] }],
      params: z.object({
        groupId: z.string().uuid().describe("The ID of the group to link to the current organization")
      }),
      body: z.object({
        roles: z
          .array(
            z.union([
              z.object({
                role: z.string().max(255),
                isTemporary: z.literal(false).default(false)
              }),
              z.object({
                role: z.string().max(255),
                isTemporary: z.literal(true),
                temporaryMode: z.nativeEnum(TemporaryPermissionMode),
                temporaryRange: z
                  .string()
                  .max(64)
                  .refine((val) => ms(val) > 0, "Temporary range must be a positive number"),
                temporaryAccessStartTime: z.string().datetime()
              })
            ])
          )
          .max(50)
          .min(1)
      }),
      response: {
        200: z.object({
          groupMembership: orgGroupMembershipSchema
        })
      }
    },
    handler: async (req) => {
      const { group } = await orgGroupMembershipService.addGroup({
        actor: req.actor,
        groupId: req.params.groupId,
        roles: req.body.roles
      });

      const full = await orgGroupMembershipService.getGroup({ actor: req.actor, groupId: req.params.groupId });

      // Only a sub-org can link a group.
      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.LINK_GROUP_TO_SUB_ORG,
          metadata: {
            groupId: req.params.groupId,
            groupName: group.name,
            roles: req.body.roles.map((r) => ({
              role: r.role,
              isTemporary: r.isTemporary,
              ...(r.isTemporary && {
                temporaryMode: r.temporaryMode,
                temporaryRange: r.temporaryRange,
                temporaryAccessStartTime: r.temporaryAccessStartTime
              })
            }))
          }
        }
      });

      return { groupMembership: full };
    }
  });

  server.route({
    method: "GET",
    url: "/memberships/groups/:groupId",
    config: {
      rateLimit: readLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    schema: {
      hide: false,
      operationId: "getOrganizationGroupMembership",
      tags: [ApiDocsTags.Groups],
      description: "Get organization group membership by group ID.",
      security: [{ bearerAuth: [] }],
      params: z.object({
        groupId: z.string().uuid()
      }),
      response: {
        200: z.object({
          groupMembership: orgGroupMembershipSchema
        })
      }
    },
    handler: async (req) => {
      const groupMembership = await orgGroupMembershipService.getGroup({
        actor: req.actor,
        groupId: req.params.groupId
      });
      return { groupMembership };
    }
  });

  server.route({
    method: "PATCH",
    url: "/memberships/groups/:groupId",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      hide: false,
      operationId: "updateOrganizationGroupMembership",
      tags: [ApiDocsTags.Groups],
      description: "Update organization group membership roles.",
      security: [{ bearerAuth: [] }],
      params: z.object({
        groupId: z.string().uuid()
      }),
      body: z.object({
        roles: z
          .array(
            z.union([
              z.object({
                role: z.string().max(255),
                isTemporary: z.literal(false).default(false)
              }),
              z.object({
                role: z.string().max(255),
                isTemporary: z.literal(true),
                temporaryMode: z.nativeEnum(TemporaryPermissionMode),
                temporaryRange: z
                  .string()
                  .max(64)
                  .refine((val) => ms(val) > 0, "Temporary range must be a positive number"),
                temporaryAccessStartTime: z.string().datetime()
              })
            ])
          )
          .max(50)
          .min(1)
      }),
      response: {
        200: z.object({
          groupMembership: orgGroupMembershipSchema
        })
      }
    },
    handler: async (req) => {
      const { group } = await orgGroupMembershipService.updateGroup({
        actor: req.actor,
        groupId: req.params.groupId,
        roles: req.body.roles
      });

      const full = await orgGroupMembershipService.getGroup({ actor: req.actor, groupId: req.params.groupId });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.UPDATE_GROUP_ORG_MEMBERSHIP,
          metadata: {
            groupId: req.params.groupId,
            groupName: group.name,
            roles: req.body.roles.map((r) => ({
              role: r.role,
              isTemporary: r.isTemporary,
              ...(r.isTemporary && {
                temporaryMode: r.temporaryMode,
                temporaryRange: r.temporaryRange,
                temporaryAccessStartTime: r.temporaryAccessStartTime
              })
            }))
          }
        }
      });

      return { groupMembership: full };
    }
  });
};
