import { z } from "zod";

import { IdentitiesSchema, TemporaryPermissionMode } from "@app/db/schemas";
import { EventType } from "@app/domains/platform/audit-log-core/ce/module";
import { ApiDocsTags, IDENTITIES } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { ms } from "@app/lib/ms";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { auditSafeText } from "@app/server/lib/schemas";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { identityMetadataListInputSchema } from "./helpers/identity-metadata-schema";
import { TMachineIdentitiesRouterDeps } from "./types";

const sanitizedIdentitySchema = IdentitiesSchema.pick({
  id: true,
  name: true,
  orgId: true,
  projectId: true,
  createdAt: true,
  updatedAt: true,
  hasDeleteProtection: true,
  isDisabled: true
}).extend({
  activeLockoutAuthMethods: z.string().array().optional(),
  authMethods: z.string().array().optional(),
  metadata: z
    .object({
      key: z.string(),
      value: z.string(),
      id: z.string()
    })
    .array()
    .optional()
});

// Mounted at /api/v1/projects: identities a project owns.
export const registerProjectIdentityRouter = async (
  server: FastifyZodProvider,
  { projectIdentityService, auditLogRecorderService }: TMachineIdentitiesRouterDeps
) => {
  server.route({
    method: "POST",
    url: "/:projectId/identities",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      hide: false,
      operationId: "createProjectMachineIdentity",
      tags: [ApiDocsTags.Identities],
      description: "Create an identity in a project",
      security: [{ bearerAuth: [] }],
      params: z.object({
        projectId: z.string().trim().describe("The ID of the project to create the identity in")
      }),
      body: z.object({
        name: auditSafeText(z.string().trim().min(1).max(255)).describe(IDENTITIES.CREATE.name),
        hasDeleteProtection: z.boolean().default(false).describe(IDENTITIES.CREATE.hasDeleteProtection),
        isDisabled: z.boolean().optional().describe(IDENTITIES.CREATE.isDisabled),
        metadata: identityMetadataListInputSchema.optional().describe(IDENTITIES.CREATE.metadata),
        roles: z
          .array(
            z.union([
              z.object({
                role: z.string().max(255).min(1),
                isTemporary: z.literal(false).default(false)
              }),
              z.object({
                role: z.string().max(255).min(1),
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
          identity: sanitizedIdentitySchema
        })
      }
    },
    handler: async (req) => {
      const identity = await projectIdentityService.createProjectIdentity({
        actor: req.actor,
        projectId: req.params.projectId,
        name: req.body.name,
        hasDeleteProtection: req.body.hasDeleteProtection,
        isDisabled: req.body.isDisabled,
        metadata: req.body.metadata,
        roles: req.body.roles
      });

      await auditLogRecorderService.record(req.actor, {
        projectId: req.params.projectId,
        event: {
          type: EventType.CREATE_IDENTITY,
          metadata: {
            identityId: identity.id,
            name: req.body.name,
            hasDeleteProtection: req.body.hasDeleteProtection,
            isDisabled: req.body.isDisabled,
            metadata: req.body.metadata,
            roles: req.body.roles?.map((role) =>
              role.isTemporary
                ? {
                    role: role.role,
                    isTemporary: role.isTemporary,
                    temporaryMode: role.temporaryMode,
                    temporaryRange: role.temporaryRange,
                    temporaryAccessStartTime: role.temporaryAccessStartTime
                  }
                : { role: role.role, isTemporary: role.isTemporary }
            )
          }
        }
      });

      return { identity };
    }
  });

  server.route({
    method: "PATCH",
    url: "/:projectId/identities/:identityId",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      hide: false,
      operationId: "updateProjectMachineIdentity",
      tags: [ApiDocsTags.Identities],
      description: "Update an identity in a project",
      security: [{ bearerAuth: [] }],
      params: z.object({
        projectId: z.string().trim().describe("The ID of the project"),
        identityId: z.string().trim().describe(IDENTITIES.UPDATE.identityId)
      }),
      body: z.object({
        name: z.string().trim().min(1).max(255).optional().describe(IDENTITIES.UPDATE.name),
        hasDeleteProtection: z.boolean().optional().describe(IDENTITIES.UPDATE.hasDeleteProtection),
        metadata: identityMetadataListInputSchema.optional().describe(IDENTITIES.UPDATE.metadata)
      }),
      response: {
        200: z.object({
          identity: sanitizedIdentitySchema
        })
      }
    },
    handler: async (req) => {
      const identity = await projectIdentityService.updateProjectIdentity({
        actor: req.actor,
        projectId: req.params.projectId,
        identityId: req.params.identityId,
        name: req.body.name,
        hasDeleteProtection: req.body.hasDeleteProtection,
        metadata: req.body.metadata
      });

      await auditLogRecorderService.record(req.actor, {
        projectId: req.params.projectId,
        event: {
          type: EventType.UPDATE_IDENTITY,
          metadata: {
            identityId: req.params.identityId,
            name: req.body.name,
            hasDeleteProtection: req.body.hasDeleteProtection,
            metadata: req.body.metadata
          }
        }
      });

      return { identity };
    }
  });

  server.route({
    method: "PATCH",
    url: "/:projectId/identities/:identityId/status",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      hide: false,
      operationId: "updateProjectMachineIdentityStatus",
      tags: [ApiDocsTags.Identities],
      description: "Disable or enable a machine identity in a project",
      security: [{ bearerAuth: [] }],
      params: z.object({
        projectId: z.string().trim().min(1).max(36).describe(IDENTITIES.UPDATE_STATUS.projectId),
        identityId: z.string().trim().uuid().toLowerCase().describe(IDENTITIES.UPDATE_STATUS.identityId)
      }),
      body: z.object({
        isDisabled: z.boolean().describe(IDENTITIES.UPDATE_STATUS.isDisabled)
      }),
      response: {
        200: z.object({
          identity: sanitizedIdentitySchema
        })
      }
    },
    handler: async (req) => {
      const identity = await projectIdentityService.setProjectIdentityDisabled({
        actor: req.actor,
        projectId: req.params.projectId,
        identityId: req.params.identityId,
        isDisabled: req.body.isDisabled
      });

      await auditLogRecorderService.record(req.actor, {
        projectId: req.params.projectId,
        event: {
          type: EventType.UPDATE_IDENTITY,
          metadata: {
            identityId: identity.id,
            name: identity.name,
            isDisabled: identity.isDisabled
          }
        }
      });

      return { identity };
    }
  });

  server.route({
    method: "DELETE",
    url: "/:projectId/identities/:identityId",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      hide: false,
      operationId: "deleteProjectMachineIdentity",
      tags: [ApiDocsTags.Identities],
      description: "Delete an identity from a project",
      security: [{ bearerAuth: [] }],
      params: z.object({
        projectId: z.string().trim().describe("The ID of the project"),
        identityId: z.string().trim().describe(IDENTITIES.DELETE.identityId)
      }),
      response: {
        200: z.object({
          identity: sanitizedIdentitySchema
        })
      }
    },
    handler: async (req) => {
      const identity = await projectIdentityService.deleteProjectIdentity({
        actor: req.actor,
        projectId: req.params.projectId,
        identityId: req.params.identityId
      });

      await auditLogRecorderService.record(req.actor, {
        projectId: req.params.projectId,
        event: {
          type: EventType.DELETE_IDENTITY,
          metadata: {
            identityId: req.params.identityId
          }
        }
      });

      return { identity };
    }
  });

  server.route({
    method: "GET",
    url: "/:projectId/identities/:identityId",
    config: {
      rateLimit: readLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    schema: {
      hide: false,
      operationId: "getProjectMachineIdentityById",
      tags: [ApiDocsTags.Identities],
      description: "Get an identity by ID in a project",
      security: [{ bearerAuth: [] }],
      params: z.object({
        projectId: z.string().trim().describe("The ID of the project"),
        identityId: z.string().trim().describe(IDENTITIES.GET_BY_ID.identityId)
      }),
      response: {
        200: z.object({
          identity: sanitizedIdentitySchema
        })
      }
    },
    handler: async (req) => {
      const identity = await projectIdentityService.getProjectIdentity({
        actor: req.actor,
        projectId: req.params.projectId,
        identityId: req.params.identityId
      });
      return { identity };
    }
  });

  server.route({
    method: "GET",
    url: "/:projectId/identities",
    config: {
      rateLimit: readLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    schema: {
      hide: false,
      operationId: "listProjectMachineIdentities",
      tags: [ApiDocsTags.Identities],
      description: "List identities in a project",
      security: [{ bearerAuth: [] }],
      params: z.object({
        projectId: z.string().trim().describe("The ID of the project")
      }),
      querystring: z.object({
        offset: z.coerce.number().min(0).default(0).describe(IDENTITIES.LIST.offset).optional(),
        limit: z.coerce.number().min(1).max(1000).default(20).describe(IDENTITIES.LIST.limit).optional(),
        search: z.string().trim().describe(IDENTITIES.LIST.search).optional()
      }),
      response: {
        200: z.object({
          identities: z.array(sanitizedIdentitySchema),
          totalCount: z.number()
        })
      }
    },
    handler: async (req) => {
      const { docs: identities, count: totalCount } = await projectIdentityService.listProjectIdentities({
        actor: req.actor,
        projectId: req.params.projectId,
        offset: req.query.offset,
        limit: req.query.limit,
        search: req.query.search
      });
      return { identities, totalCount };
    }
  });
};
