import slugify from "@sindresorhus/slugify";
import { z } from "zod";

import { TemporaryPermissionMode } from "@app/db/schemas";
import { EntityNotFoundError } from "@app/domains/lib/errors";
import { ProjectPermissionV2Schema } from "@app/domains/platform/projects/ce/module";
import { ApiDocsTags, IDENTITY_ADDITIONAL_PRIVILEGE_V2 } from "@app/lib/api-docs";
import { ActorType, AuthMode } from "@app/lib/auth/actor-types";
import { ms } from "@app/lib/ms";
import { alphaNumericNanoId } from "@app/lib/nanoid";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { checkForInvalidPermissionCombination } from "@app/server/lib/project-permission-input";
import { slugSchema } from "@app/server/lib/schemas";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";
import { SanitizedIdentityPrivilegeSchema } from "@app/server/routes/sanitizedSchema/identitiy-additional-privilege";

import { TProjectPrivilegeService } from "../services/project-privileges/service";

export type TIdentityProjectPrivilegeV2RouterDeps = {
  projectPrivilegeService: TProjectPrivilegeService;
};

// Mounted at /api/v2/identity-project-additional-privilege.
export const registerIdentityProjectPrivilegeV2Router = async (
  server: FastifyZodProvider,
  { projectPrivilegeService }: TIdentityProjectPrivilegeV2RouterDeps
) => {
  // A privilege named by id, as an identity's.
  const findIdentityPrivilege = async (privilegeId: string) => {
    const privilege = await projectPrivilegeService.findPrivilegeById(privilegeId);
    if (!privilege.actorIdentityId) {
      throw new EntityNotFoundError({ message: `Identity privilege with id ${privilegeId} not found` });
    }
    return { identityId: privilege.actorIdentityId, projectId: privilege.projectId as string };
  };

  server.route({
    method: "POST",
    url: "/",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      hide: false,
      operationId: "createIdentityProjectAdditionalPrivilege",
      tags: [ApiDocsTags.IdentitySpecificPrivilegesV2],
      description: "Add an additional privilege for identity.",
      security: [
        {
          bearerAuth: []
        }
      ],
      body: z.object({
        identityId: z.string().min(1).describe(IDENTITY_ADDITIONAL_PRIVILEGE_V2.CREATE.identityId),
        projectId: z.string().min(1).describe(IDENTITY_ADDITIONAL_PRIVILEGE_V2.CREATE.projectId),
        slug: slugSchema({ min: 1, max: 60 }).optional().describe(IDENTITY_ADDITIONAL_PRIVILEGE_V2.CREATE.slug),
        permissions: ProjectPermissionV2Schema.array()
          .describe(IDENTITY_ADDITIONAL_PRIVILEGE_V2.CREATE.permission)
          .refine(checkForInvalidPermissionCombination),
        type: z.discriminatedUnion("isTemporary", [
          z.object({
            isTemporary: z.literal(false)
          }),
          z.object({
            isTemporary: z.literal(true),
            temporaryMode: z
              .nativeEnum(TemporaryPermissionMode)
              .describe(IDENTITY_ADDITIONAL_PRIVILEGE_V2.CREATE.temporaryMode),
            temporaryRange: z
              .string()
              .refine((val) => ms(val) > 0, "Temporary range must be a positive number")
              .describe(IDENTITY_ADDITIONAL_PRIVILEGE_V2.CREATE.temporaryRange),
            temporaryAccessStartTime: z
              .string()
              .datetime()
              .describe(IDENTITY_ADDITIONAL_PRIVILEGE_V2.CREATE.temporaryAccessStartTime)
          })
        ])
      }),
      response: {
        200: z.object({
          privilege: SanitizedIdentityPrivilegeSchema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const privilege = await projectPrivilegeService.createPrivilege({
        actor: req.actor,
        projectId: req.body.projectId,
        target: { type: ActorType.IDENTITY, id: req.body.identityId },
        name: req.body.slug || slugify(alphaNumericNanoId(8)),
        permissions: req.body.permissions,
        temporary: req.body.type
      });

      return {
        privilege: {
          ...privilege,
          identityId: req.body.identityId,
          projectId: req.body.projectId,
          slug: privilege.name
        }
      };
    }
  });

  server.route({
    method: "PATCH",
    url: "/:id",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      hide: false,
      operationId: "updateIdentityProjectAdditionalPrivilege",
      tags: [ApiDocsTags.IdentitySpecificPrivilegesV2],
      description: "Update a specific identity privilege.",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        id: z.string().trim().describe(IDENTITY_ADDITIONAL_PRIVILEGE_V2.UPDATE.id)
      }),
      body: z.object({
        slug: slugSchema({ min: 1, max: 60 }).describe(IDENTITY_ADDITIONAL_PRIVILEGE_V2.UPDATE.slug),
        permissions: ProjectPermissionV2Schema.array()
          .optional()
          .describe(IDENTITY_ADDITIONAL_PRIVILEGE_V2.UPDATE.privilegePermission)
          .refine(checkForInvalidPermissionCombination),
        type: z.discriminatedUnion("isTemporary", [
          z.object({ isTemporary: z.literal(false).describe(IDENTITY_ADDITIONAL_PRIVILEGE_V2.UPDATE.isTemporary) }),
          z.object({
            isTemporary: z.literal(true).describe(IDENTITY_ADDITIONAL_PRIVILEGE_V2.UPDATE.isTemporary),
            temporaryMode: z
              .nativeEnum(TemporaryPermissionMode)
              .describe(IDENTITY_ADDITIONAL_PRIVILEGE_V2.UPDATE.temporaryMode),
            temporaryRange: z
              .string()
              .refine((val) => typeof val === "undefined" || ms(val) > 0, "Temporary range must be a positive number")
              .describe(IDENTITY_ADDITIONAL_PRIVILEGE_V2.UPDATE.temporaryRange),
            temporaryAccessStartTime: z
              .string()
              .datetime()
              .describe(IDENTITY_ADDITIONAL_PRIVILEGE_V2.UPDATE.temporaryAccessStartTime)
          })
        ])
      }),
      response: {
        200: z.object({
          privilege: SanitizedIdentityPrivilegeSchema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const { identityId, projectId } = await findIdentityPrivilege(req.params.id);

      const privilege = await projectPrivilegeService.updatePrivilege({
        actor: req.actor,
        projectId,
        target: { type: ActorType.IDENTITY, id: identityId },
        privilegeId: req.params.id,
        changes: { name: req.body.slug, ...req.body.type, permissions: req.body.permissions || undefined }
      });

      return {
        privilege: {
          ...privilege,
          identityId,
          projectId,
          slug: privilege.name
        }
      };
    }
  });

  server.route({
    method: "DELETE",
    url: "/:id",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      hide: false,
      operationId: "deleteIdentityProjectAdditionalPrivilege",
      tags: [ApiDocsTags.IdentitySpecificPrivilegesV2],
      description: "Delete the specified identity privilege.",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        id: z.string().trim().describe(IDENTITY_ADDITIONAL_PRIVILEGE_V2.DELETE.id)
      }),
      response: {
        200: z.object({
          privilege: SanitizedIdentityPrivilegeSchema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const { identityId, projectId } = await findIdentityPrivilege(req.params.id);

      const privilege = await projectPrivilegeService.deletePrivilege({
        actor: req.actor,
        projectId,
        target: { type: ActorType.IDENTITY, id: identityId },
        privilegeId: req.params.id
      });

      return {
        privilege: {
          ...privilege,
          identityId,
          projectId,
          slug: privilege.name
        }
      };
    }
  });

  server.route({
    method: "GET",
    url: "/:id",
    config: {
      rateLimit: readLimit
    },
    schema: {
      hide: false,
      operationId: "getIdentityProjectAdditionalPrivilege",
      tags: [ApiDocsTags.IdentitySpecificPrivilegesV2],
      description: "Retrieve details of a specific privilege by id.",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        id: z.string().min(1).describe(IDENTITY_ADDITIONAL_PRIVILEGE_V2.GET_BY_ID.id)
      }),
      response: {
        200: z.object({
          privilege: SanitizedIdentityPrivilegeSchema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const { identityId, projectId } = await findIdentityPrivilege(req.params.id);

      const privilege = await projectPrivilegeService.getPrivilege({
        actor: req.actor,
        projectId,
        target: { type: ActorType.IDENTITY, id: identityId },
        privilegeId: req.params.id
      });

      return {
        privilege: {
          ...privilege,
          identityId,
          projectId,
          slug: privilege.name
        }
      };
    }
  });

  server.route({
    method: "GET",
    url: "/slug/:privilegeSlug",
    config: {
      rateLimit: readLimit
    },
    schema: {
      hide: false,
      operationId: "getIdentityProjectAdditionalPrivilegeBySlug",
      tags: [ApiDocsTags.IdentitySpecificPrivilegesV2],
      description: "Retrieve details of a specific privilege by slug.",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        privilegeSlug: z.string().min(1).describe(IDENTITY_ADDITIONAL_PRIVILEGE_V2.GET_BY_SLUG.slug)
      }),
      querystring: z.object({
        identityId: z.string().min(1).describe(IDENTITY_ADDITIONAL_PRIVILEGE_V2.GET_BY_SLUG.identityId),
        projectSlug: z.string().min(1).describe(IDENTITY_ADDITIONAL_PRIVILEGE_V2.GET_BY_SLUG.projectSlug)
      }),
      response: {
        200: z.object({
          privilege: SanitizedIdentityPrivilegeSchema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const projectId = await projectPrivilegeService.findProjectIdBySlug({
        slug: req.query.projectSlug,
        orgId: req.actor.orgId
      });

      const privilege = await projectPrivilegeService.getPrivilegeByName({
        actor: req.actor,
        projectId,
        target: { type: ActorType.IDENTITY, id: req.query.identityId },
        name: req.params.privilegeSlug
      });

      return {
        privilege: {
          ...privilege,
          identityId: req.query.identityId,
          projectId,
          slug: privilege.name
        }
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
      hide: false,
      operationId: "listIdentityProjectAdditionalPrivileges",
      tags: [ApiDocsTags.IdentitySpecificPrivilegesV2],
      description: "List privileges for the specified identity by project.",
      security: [
        {
          bearerAuth: []
        }
      ],
      querystring: z.object({
        identityId: z.string().min(1).describe(IDENTITY_ADDITIONAL_PRIVILEGE_V2.LIST.identityId),
        projectId: z.string().min(1).describe(IDENTITY_ADDITIONAL_PRIVILEGE_V2.LIST.projectId)
      }),
      response: {
        200: z.object({
          privileges: SanitizedIdentityPrivilegeSchema.omit({ permissions: true }).array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const privileges = await projectPrivilegeService.listPrivileges({
        actor: req.actor,
        projectId: req.query.projectId,
        target: { type: ActorType.IDENTITY, id: req.query.identityId }
      });

      return {
        privileges: privileges.map((privilege) => ({
          ...privilege,
          identityId: req.query.identityId,
          projectId: req.query.projectId,
          slug: privilege.name
        }))
      };
    }
  });
};
