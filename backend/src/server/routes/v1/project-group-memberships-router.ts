import { z } from "zod";

import {
  AccessScope,
  GroupsSchema,
  ProjectMembershipRole,
  ProjectUserMembershipRolesSchema,
  TemporaryPermissionMode
} from "@app/db/schemas";
import { EventType } from "@app/ee/services/audit-log/audit-log-types";
import { ApiDocsTags, PROJECTS } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { ms } from "@app/lib/ms";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

/**
 * Project group memberships.
 * - Scope: projects/:projectId (explicit in path).
 * - Actor type: groups. Resource: the membership (id, roles), not the group in isolation.
 */
const projectGroupMembershipRoleSchema = z.object({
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

const projectGroupMembershipSchema = z.object({
  id: z.string().uuid(),
  groupId: z.string().uuid(),
  projectId: z.string(),
  group: GroupsSchema.pick({ id: true, name: true, slug: true }).extend({
    orgId: z.string().uuid().optional()
  }),
  roles: z.array(projectGroupMembershipRoleSchema),
  createdAt: z.date(),
  updatedAt: z.date()
});

export const registerProjectGroupMembershipsRouter = async (server: FastifyZodProvider) => {
  server.route({
    method: "GET",
    url: "/groups",
    config: {
      rateLimit: readLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    schema: {
      hide: false,
      operationId: "listProjectGroupMemberships",
      tags: [ApiDocsTags.ProjectGroups],
      description: "List project group memberships.",
      security: [{ bearerAuth: [] }],
      params: z.object({
        projectId: z.string().trim().describe(PROJECTS.LIST_GROUPS_IN_PROJECT.projectId)
      }),
      response: {
        200: z.object({
          groupMemberships: z.array(projectGroupMembershipSchema)
        })
      }
    },
    handler: async (req) => {
      const { memberships: groupMemberships } = await server.services.membershipGroup.listMemberships({
        actor: req.actor,
        scopeData: {
          scope: AccessScope.Project,
          orgId: req.actor.orgId,
          projectId: req.params.projectId
        },
        data: {}
      });

      return {
        groupMemberships: groupMemberships.map((el) => ({
          ...el,
          groupId: el.actorGroupId as string,
          projectId: req.params.projectId,
          group: el.group
        }))
      };
    }
  });

  server.route({
    method: "POST",
    url: "/groups/:groupId",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      hide: false,
      operationId: "createProjectGroupMembership",
      tags: [ApiDocsTags.ProjectGroups],
      description: "Add a group from the organization to the project by creating a project group membership.",
      security: [{ bearerAuth: [] }],
      params: z.object({
        projectId: z.string().trim(),
        groupId: z.string().uuid()
      }),
      body: z.object({
        role: z.string().trim().min(1).default(ProjectMembershipRole.NoAccess).optional(),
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
          .optional()
      }),
      response: {
        200: z.object({
          groupMembership: projectGroupMembershipSchema
        })
      }
    },
    handler: async (req) => {
      const roles =
        req.body.roles ??
        (req.body.role
          ? [{ role: req.body.role, isTemporary: false }]
          : [{ role: ProjectMembershipRole.NoAccess, isTemporary: false }]);
      const { group } = await server.services.membershipGroup.createMembership({
        actor: req.actor,
        data: { groupId: req.params.groupId, roles },
        scopeData: {
          scope: AccessScope.Project,
          orgId: req.actor.orgId,
          projectId: req.params.projectId
        }
      });

      const { membership: full } = await server.services.membershipGroup.getMembershipByGroupId({
        actor: req.actor,
        scopeData: {
          scope: AccessScope.Project,
          orgId: req.actor.orgId,
          projectId: req.params.projectId
        },
        selector: { groupId: req.params.groupId }
      });

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        projectId: req.params.projectId,
        event: {
          type: EventType.ADD_GROUP_TO_PROJECT,
          metadata: {
            groupId: req.params.groupId,
            groupName: group.name,
            roles: roles.map((r) => ({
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

      return {
        groupMembership: {
          ...full,
          groupId: full.actorGroupId as string,
          projectId: req.params.projectId,
          group: full.group
        }
      };
    }
  });

  server.route({
    method: "GET",
    url: "/groups/:groupId",
    config: {
      rateLimit: readLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    schema: {
      hide: false,
      operationId: "getProjectGroupMembership",
      tags: [ApiDocsTags.ProjectGroups],
      description: "Get project group membership by group ID.",
      security: [{ bearerAuth: [] }],
      params: z.object({
        projectId: z.string().trim(),
        groupId: z.string().uuid()
      }),
      response: {
        200: z.object({
          groupMembership: projectGroupMembershipSchema
        })
      }
    },
    handler: async (req) => {
      const { membership } = await server.services.membershipGroup.getMembershipByGroupId({
        actor: req.actor,
        scopeData: {
          scope: AccessScope.Project,
          orgId: req.actor.orgId,
          projectId: req.params.projectId
        },
        selector: { groupId: req.params.groupId }
      });

      return {
        groupMembership: {
          ...membership,
          groupId: membership.actorGroupId as string,
          projectId: req.params.projectId,
          group: membership.group
        }
      };
    }
  });

  server.route({
    method: "PATCH",
    url: "/groups/:groupId",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      hide: false,
      operationId: "updateProjectGroupMembership",
      tags: [ApiDocsTags.ProjectGroups],
      description: "Update project group membership roles.",
      security: [{ bearerAuth: [] }],
      params: z.object({
        projectId: z.string().trim(),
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
          .describe(PROJECTS.UPDATE_GROUP_IN_PROJECT.roles)
      }),
      response: {
        200: z.object({
          roles: ProjectUserMembershipRolesSchema.array()
        })
      }
    },
    handler: async (req) => {
      const { membership: groupMembership, group } = await server.services.membershipGroup.updateMembership({
        actor: req.actor,
        selector: { groupId: req.params.groupId },
        data: { roles: req.body.roles },
        scopeData: {
          scope: AccessScope.Project,
          orgId: req.actor.orgId,
          projectId: req.params.projectId
        }
      });

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        projectId: req.params.projectId,
        event: {
          type: EventType.UPDATE_GROUP_PROJECT_MEMBERSHIP,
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

      return {
        roles: groupMembership.roles.map((el) => ({ ...el, projectMembershipId: groupMembership.id }))
      };
    }
  });

  server.route({
    method: "DELETE",
    url: "/groups/:groupId",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      hide: false,
      operationId: "removeProjectGroupMembership",
      tags: [ApiDocsTags.ProjectGroups],
      description: "Remove group from project.",
      security: [{ bearerAuth: [] }],
      params: z.object({
        projectId: z.string().trim(),
        groupId: z.string().uuid()
      }),
      response: {
        200: z.object({
          groupMembership: projectGroupMembershipSchema
            .pick({ id: true, groupId: true, projectId: true })
            .extend({ createdAt: z.date(), updatedAt: z.date() })
        })
      }
    },
    handler: async (req) => {
      const { membership: groupMembership, group } = await server.services.membershipGroup.deleteMembership({
        actor: req.actor,
        selector: { groupId: req.params.groupId },
        scopeData: {
          scope: AccessScope.Project,
          orgId: req.actor.orgId,
          projectId: req.params.projectId
        }
      });

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        projectId: req.params.projectId,
        event: {
          type: EventType.REMOVE_GROUP_FROM_PROJECT,
          metadata: {
            groupId: req.params.groupId,
            groupName: group.name
          }
        }
      });

      return {
        groupMembership: {
          id: groupMembership.id,
          groupId: groupMembership.actorGroupId as string,
          projectId: req.params.projectId,
          createdAt: groupMembership.createdAt,
          updatedAt: groupMembership.updatedAt
        }
      };
    }
  });
};
