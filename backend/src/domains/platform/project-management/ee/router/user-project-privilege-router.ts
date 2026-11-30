import slugify from "@sindresorhus/slugify";
import { z } from "zod";

import { TemporaryPermissionMode } from "@app/db/schemas";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { ProjectPermissionV2Schema } from "@app/domains/platform/projects/ce/module";
import { PROJECT_USER_ADDITIONAL_PRIVILEGE } from "@app/lib/api-docs";
import { ActorType, AuthMode } from "@app/lib/auth/actor-types";
import { ms } from "@app/lib/ms";
import { alphaNumericNanoId } from "@app/lib/nanoid";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { checkForInvalidPermissionCombination } from "@app/server/lib/project-permission-input";
import { slugSchema } from "@app/server/lib/schemas";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";
import { SanitizedUserProjectAdditionalPrivilegeSchema } from "@app/server/routes/sanitizedSchema/user-additional-privilege";

import { TProjectPrivilegeService } from "../services/project-privileges/service";

export type TUserProjectPrivilegeRouterDeps = {
  projectPrivilegeService: TProjectPrivilegeService;
};

// Mounted at /api/v1/user-project-additional-privilege.
export const registerUserProjectPrivilegeRouter = async (
  server: FastifyZodProvider,
  { projectPrivilegeService }: TUserProjectPrivilegeRouterDeps
) => {
  // The privilege as the routes name it: a user's, with no approval behind it when it is about to change.
  const findUserPrivilege = async (privilegeId: string) => {
    const privilege = await projectPrivilegeService.findPrivilegeById(privilegeId);
    if (!privilege.actorUserId)
      throw new EntityNotFoundError({ message: `Privilege with id ${privilegeId} not found` });
    return { ...privilege, actorUserId: privilege.actorUserId, projectId: privilege.projectId as string };
  };

  server.route({
    url: "/",
    method: "POST",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "createUserProjectAdditionalPrivilege",
      body: z.object({
        projectMembershipId: z.string().min(1).describe(PROJECT_USER_ADDITIONAL_PRIVILEGE.CREATE.projectMembershipId),
        slug: slugSchema({ min: 1, max: 60 }).optional().describe(PROJECT_USER_ADDITIONAL_PRIVILEGE.CREATE.slug),
        permissions: ProjectPermissionV2Schema.array()
          .describe(PROJECT_USER_ADDITIONAL_PRIVILEGE.CREATE.permissions)
          .refine(checkForInvalidPermissionCombination),
        type: z.discriminatedUnion("isTemporary", [
          z.object({
            isTemporary: z.literal(false)
          }),
          z.object({
            isTemporary: z.literal(true),
            temporaryMode: z
              .nativeEnum(TemporaryPermissionMode)
              .describe(PROJECT_USER_ADDITIONAL_PRIVILEGE.CREATE.temporaryMode),
            temporaryRange: z
              .string()
              .refine((val) => ms(val) > 0, "Temporary range must be a positive number")
              .describe(PROJECT_USER_ADDITIONAL_PRIVILEGE.CREATE.temporaryRange),
            temporaryAccessStartTime: z
              .string()
              .datetime()
              .describe(PROJECT_USER_ADDITIONAL_PRIVILEGE.CREATE.temporaryAccessStartTime)
          })
        ])
      }),
      response: {
        200: z.object({
          privilege: SanitizedUserProjectAdditionalPrivilegeSchema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      const { userId, projectId } = await projectPrivilegeService.findUserProjectMembership({
        orgId: req.actor.orgId,
        membershipId: req.body.projectMembershipId
      });

      const privilege = await projectPrivilegeService.createPrivilege({
        actor: req.actor,
        projectId,
        target: { type: ActorType.USER, id: userId },
        name: req.body.slug || slugify(alphaNumericNanoId(8)),
        permissions: req.body.permissions,
        temporary: req.body.type
      });

      return { privilege: { ...privilege, userId, projectId, slug: privilege.name } };
    }
  });

  server.route({
    method: "PATCH",
    url: "/:privilegeId",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "updateUserProjectAdditionalPrivilege",
      params: z.object({
        privilegeId: z.string().min(1).describe(PROJECT_USER_ADDITIONAL_PRIVILEGE.UPDATE.privilegeId)
      }),
      body: z
        .object({
          slug: slugSchema({ min: 1, max: 60 }).describe(PROJECT_USER_ADDITIONAL_PRIVILEGE.UPDATE.slug),
          permissions: ProjectPermissionV2Schema.array()
            .optional()
            .describe(PROJECT_USER_ADDITIONAL_PRIVILEGE.UPDATE.permissions)
            .refine(checkForInvalidPermissionCombination),
          type: z.discriminatedUnion("isTemporary", [
            z.object({ isTemporary: z.literal(false).describe(PROJECT_USER_ADDITIONAL_PRIVILEGE.UPDATE.isTemporary) }),
            z.object({
              isTemporary: z.literal(true).describe(PROJECT_USER_ADDITIONAL_PRIVILEGE.UPDATE.isTemporary),
              temporaryMode: z
                .nativeEnum(TemporaryPermissionMode)
                .describe(PROJECT_USER_ADDITIONAL_PRIVILEGE.UPDATE.temporaryMode),
              temporaryRange: z
                .string()
                .refine((val) => typeof val === "undefined" || ms(val) > 0, "Temporary range must be a positive number")
                .describe(PROJECT_USER_ADDITIONAL_PRIVILEGE.UPDATE.temporaryRange),
              temporaryAccessStartTime: z
                .string()
                .datetime()
                .describe(PROJECT_USER_ADDITIONAL_PRIVILEGE.UPDATE.temporaryAccessStartTime)
            })
          ])
        })
        .partial(),
      response: {
        200: z.object({
          privilege: SanitizedUserProjectAdditionalPrivilegeSchema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      const existing = await findUserPrivilege(req.params.privilegeId);
      if (existing.grantId) {
        throw new RuleViolationError({
          message: "Cannot update a privilege that was granted through an access approval request"
        });
      }
      if (await projectPrivilegeService.isLinkedToAccessApproval(req.params.privilegeId)) {
        throw new RuleViolationError({
          message: "Cannot update a privilege that was created from an access approval request"
        });
      }

      const privilege = await projectPrivilegeService.updatePrivilege({
        actor: req.actor,
        projectId: existing.projectId,
        target: { type: ActorType.USER, id: existing.actorUserId },
        privilegeId: req.params.privilegeId,
        changes: { name: req.body.slug, permissions: req.body.permissions, ...req.body.type }
      });

      return {
        privilege: { ...privilege, userId: existing.actorUserId, projectId: existing.projectId, slug: privilege.name }
      };
    }
  });

  server.route({
    method: "DELETE",
    url: "/:privilegeId",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "deleteUserProjectAdditionalPrivilege",
      params: z.object({
        privilegeId: z.string().describe(PROJECT_USER_ADDITIONAL_PRIVILEGE.DELETE.privilegeId)
      }),
      response: {
        200: z.object({
          privilege: SanitizedUserProjectAdditionalPrivilegeSchema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      const existing = await findUserPrivilege(req.params.privilegeId);
      if (await projectPrivilegeService.isLinkedToAccessApproval(req.params.privilegeId)) {
        throw new RuleViolationError({
          message: "Cannot delete a privilege that was created from an access approval request"
        });
      }

      const privilege = await projectPrivilegeService.deletePrivilege({
        actor: req.actor,
        projectId: existing.projectId,
        target: { type: ActorType.USER, id: existing.actorUserId },
        privilegeId: req.params.privilegeId
      });

      return {
        privilege: { ...privilege, userId: existing.actorUserId, projectId: existing.projectId, slug: privilege.name }
      };
    }
  });

  server.route({
    method: "GET",
    url: "/",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listUserProjectAdditionalPrivileges",
      querystring: z.object({
        projectMembershipId: z.string().describe(PROJECT_USER_ADDITIONAL_PRIVILEGE.LIST.projectMembershipId)
      }),
      response: {
        200: z.object({
          privileges: SanitizedUserProjectAdditionalPrivilegeSchema.omit({ permissions: true })
            .extend({
              isLinkedToAccessApproval: z.boolean(),
              accessApprovalRequestId: z.string().uuid().nullable(),
              policyApproverUserIds: z.string().uuid().array()
            })
            .array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { userId, projectId } = await projectPrivilegeService.findUserProjectMembership({
        orgId: req.actor.orgId,
        membershipId: req.query.projectMembershipId
      });

      const privileges = await projectPrivilegeService.listPrivilegesWithApprovalStatus({
        actor: req.actor,
        projectId,
        target: { type: ActorType.USER, id: userId }
      });

      return {
        privileges: privileges.map((privilege) => ({ ...privilege, userId, projectId, slug: privilege.name }))
      };
    }
  });

  server.route({
    method: "GET",
    url: "/:privilegeId",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "getUserProjectAdditionalPrivilege",
      params: z.object({
        privilegeId: z.string().describe(PROJECT_USER_ADDITIONAL_PRIVILEGE.GET_BY_PRIVILEGE_ID.privilegeId)
      }),
      response: {
        200: z.object({
          privilege: SanitizedUserProjectAdditionalPrivilegeSchema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const existing = await findUserPrivilege(req.params.privilegeId);

      const privilege = await projectPrivilegeService.getPrivilege({
        actor: req.actor,
        projectId: existing.projectId,
        target: { type: ActorType.USER, id: existing.actorUserId },
        privilegeId: req.params.privilegeId
      });

      return {
        privilege: { ...privilege, userId: existing.actorUserId, projectId: existing.projectId, slug: privilege.name }
      };
    }
  });
};
