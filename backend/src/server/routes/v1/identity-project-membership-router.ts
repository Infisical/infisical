import { z } from "zod";

import { AccessScope, IdentityProjectMembershipsSchema, SecretFolderRole } from "@app/db/schemas";
import { EventType, SecretFolderAccessEventMetadata } from "@app/ee/services/audit-log/audit-log-types";
import { ApiDocsTags, FOLDER_ACCESS, PROJECT_IDENTITIES } from "@app/lib/api-docs";
import { ActorType, AuthMode } from "@app/lib/auth/actor-types";
import { prefixWithSlash, removeTrailingSlash } from "@app/lib/fn";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { temporaryPermissionTypeSchema } from "@app/server/lib/schemas";
import { getTelemetryDistinctId } from "@app/server/lib/telemetry";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";
import { PostHogEventTypes } from "@app/services/telemetry/telemetry-types";

import { SanitizedFolderAccessIdentitySchema, SanitizedFolderAccessSchema } from "../sanitizedSchema/folder-access";
import { booleanSchema } from "../sanitizedSchemas";

const folderAccessFolderFields = (docs: { environmentSlug: string; secretPath: string }) => ({
  environmentSlug: z.string().trim().min(1).max(64).describe(docs.environmentSlug),
  secretPath: z
    .string()
    .trim()
    .min(1)
    .max(1024)
    .transform(prefixWithSlash)
    .transform(removeTrailingSlash)
    .describe(docs.secretPath)
});

const identityFolderAccessParamsSchema = z.object({
  projectId: z.string().trim().min(1).max(64).describe(FOLDER_ACCESS.CREATE.projectId),
  identityId: z.string().uuid().describe(FOLDER_ACCESS.CREATE.identityId)
});

const folderAccessCreateTypeSchema = temporaryPermissionTypeSchema(FOLDER_ACCESS.CREATE);
const folderAccessUpdateTypeSchema = temporaryPermissionTypeSchema(FOLDER_ACCESS.UPDATE);

const identityFolderAccessResponseSchema = SanitizedFolderAccessSchema.extend({
  identityId: z.string().uuid()
});

const toSecretFolderAccessAuditMetadata = (
  folderAccess: z.infer<typeof SanitizedFolderAccessSchema>,
  actor: { userId: string } | { identityId: string }
): SecretFolderAccessEventMetadata => ({
  folderAccessId: folderAccess.id,
  folderId: folderAccess.folderId,
  environment: folderAccess.environment,
  secretPath: folderAccess.secretPath,
  permission: folderAccess.permission,
  isPermissionRecursive: folderAccess.isPermissionRecursive,
  ...actor,
  isTemporary: folderAccess.isTemporary,
  ...(folderAccess.isTemporary
    ? {
        temporaryMode: folderAccess.temporaryMode ?? undefined,
        temporaryRange: folderAccess.temporaryRange ?? undefined,
        temporaryAccessStartTime: folderAccess.temporaryAccessStartTime?.toISOString(),
        temporaryAccessEndTime: folderAccess.temporaryAccessEndTime?.toISOString()
      }
    : {})
});

export const registerIdentityProjectMembershipRouter = async (server: FastifyZodProvider) => {
  server.route({
    method: "DELETE",
    url: "/identities/:identityId",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      hide: false,
      operationId: "deleteProjectIdentityMembership",
      tags: [ApiDocsTags.ProjectIdentities],
      description: "Delete project identity memberships",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        projectId: z.string().trim().describe(PROJECT_IDENTITIES.DELETE_IDENTITY_MEMBERSHIP.projectId),
        identityId: z.string().trim().describe(PROJECT_IDENTITIES.DELETE_IDENTITY_MEMBERSHIP.identityId)
      }),
      response: {
        200: z.object({
          identityMembership: IdentityProjectMembershipsSchema
        })
      }
    },
    handler: async (req) => {
      const { membership } = await server.services.membershipIdentity.deleteMembership({
        actor: req.actor,
        scopeData: {
          scope: AccessScope.Project,
          orgId: req.actor.orgId,
          projectId: req.params.projectId
        },
        selector: {
          identityId: req.params.identityId
        }
      });

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        orgId: req.actor.orgId,
        projectId: req.params.projectId,
        event: {
          type: EventType.DELETE_IDENTITY_PROJECT_MEMBERSHIP,
          metadata: {
            identityId: req.params.identityId
          }
        }
      });

      return {
        identityMembership: { ...membership, identityId: req.params.identityId, projectId: req.params.projectId }
      };
    }
  });

  server.route({
    method: "GET",
    url: "/identities/:identityId/permissions/audit",
    config: {
      rateLimit: readLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    schema: {
      hide: true,
      params: z.object({
        projectId: z.string().min(1).trim(),
        identityId: z.string().min(1).trim()
      }),
      querystring: z.object({
        includeFolderPermissions: booleanSchema.describe(FOLDER_ACCESS.PERMISSION_AUDIT.includeFolderPermissions)
      }),
      response: {
        200: z.object({
          sources: z
            .object({
              id: z.string(),
              type: z.enum(["role", "group_role", "additional_privilege"]),
              name: z.string(),
              slug: z.string().optional(),
              groupId: z.string().optional(),
              groupName: z.string().optional(),
              isTemporary: z.boolean(),
              temporaryAccessStartTime: z.string().optional(),
              temporaryAccessEndTime: z.string().optional(),
              permissions: z.array(z.unknown())
            })
            .array()
        })
      }
    },
    handler: async (req) => {
      const { sources } = await server.services.memberPermissionAudit.getIdentityPermissionAudit({
        actor: req.actor,
        projectId: req.params.projectId,
        targetIdentityId: req.params.identityId,
        includeFolderPermissions: req.query.includeFolderPermissions
      });

      await server.services.auditLog.createAuditLog({
        projectId: req.params.projectId,
        ...req.auditLogInfo,
        event: {
          type: EventType.GET_PROJECT_IDENTITY_PERMISSION_AUDIT,
          metadata: {
            targetIdentityId: req.params.identityId
          }
        }
      });

      return { sources };
    }
  });

  server.route({
    method: "POST",
    url: "/identities/:identityId/secret-folder-access",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      hide: true,
      operationId: "createIdentityFolderAccess",
      tags: [ApiDocsTags.FolderAccess],
      description: "Grant a machine identity access to a folder.",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: identityFolderAccessParamsSchema,
      body: z.object({
        ...folderAccessFolderFields(FOLDER_ACCESS.CREATE),
        permission: z.nativeEnum(SecretFolderRole).describe(FOLDER_ACCESS.CREATE.permission),
        type: folderAccessCreateTypeSchema.optional(),
        isPermissionRecursive: z.boolean().optional().describe(FOLDER_ACCESS.CREATE.isPermissionRecursive)
      }),
      response: {
        200: z.object({
          folderAccess: identityFolderAccessResponseSchema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      const { folderAccess } = await server.services.folderPermission.createFolderGrant({
        actor: req.actor,
        projectId: req.params.projectId,
        environmentSlug: req.body.environmentSlug,
        secretPath: req.body.secretPath,
        target: { actorId: req.params.identityId, actorType: ActorType.IDENTITY },
        role: req.body.permission,
        type: req.body.type,
        isPermissionRecursive: req.body.isPermissionRecursive
      });

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        orgId: req.actor.orgId,
        projectId: req.params.projectId,
        event: {
          type: EventType.CREATE_SECRET_FOLDER_ACCESS,
          metadata: toSecretFolderAccessAuditMetadata(folderAccess, { identityId: req.params.identityId })
        }
      });

      void server.services.telemetry.sendPostHogEvents({
        event: PostHogEventTypes.FolderAccessGrantCreated,
        distinctId: getTelemetryDistinctId(req),
        organizationId: req.actor.orgId,
        properties: {
          projectId: req.params.projectId,
          actorType: ActorType.IDENTITY,
          permission: folderAccess.permission,
          isTemporary: folderAccess.isTemporary,
          isPermissionRecursive: folderAccess.isPermissionRecursive
        }
      });

      return { folderAccess: { ...folderAccess, identityId: req.params.identityId } };
    }
  });

  server.route({
    method: "PATCH",
    url: "/identities/:identityId/secret-folder-access",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      hide: true,
      operationId: "updateIdentityFolderAccess",
      tags: [ApiDocsTags.FolderAccess],
      description: "Update a machine identity's access to a folder.",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: identityFolderAccessParamsSchema,
      body: z
        .object({
          ...folderAccessFolderFields(FOLDER_ACCESS.UPDATE),
          permission: z.nativeEnum(SecretFolderRole).optional().describe(FOLDER_ACCESS.UPDATE.permission),
          type: folderAccessUpdateTypeSchema.optional(),
          isPermissionRecursive: z.boolean().optional().describe(FOLDER_ACCESS.UPDATE.isPermissionRecursive)
        })
        .refine(
          (body) =>
            body.permission !== undefined || body.type !== undefined || body.isPermissionRecursive !== undefined,
          "Provide at least one of 'permission', 'type' or 'isPermissionRecursive' to update"
        ),
      response: {
        200: z.object({
          folderAccess: identityFolderAccessResponseSchema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      const { folderAccess } = await server.services.folderPermission.updateFolderGrant({
        actor: req.actor,
        projectId: req.params.projectId,
        environmentSlug: req.body.environmentSlug,
        secretPath: req.body.secretPath,
        target: { actorId: req.params.identityId, actorType: ActorType.IDENTITY },
        role: req.body.permission,
        type: req.body.type,
        isPermissionRecursive: req.body.isPermissionRecursive
      });

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        orgId: req.actor.orgId,
        projectId: req.params.projectId,
        event: {
          type: EventType.UPDATE_SECRET_FOLDER_ACCESS,
          metadata: toSecretFolderAccessAuditMetadata(folderAccess, { identityId: req.params.identityId })
        }
      });

      void server.services.telemetry.sendPostHogEvents({
        event: PostHogEventTypes.FolderAccessGrantUpdated,
        distinctId: getTelemetryDistinctId(req),
        organizationId: req.actor.orgId,
        properties: {
          projectId: req.params.projectId,
          actorType: ActorType.IDENTITY,
          permission: folderAccess.permission,
          isTemporary: folderAccess.isTemporary,
          isPermissionRecursive: folderAccess.isPermissionRecursive
        }
      });

      return { folderAccess: { ...folderAccess, identityId: req.params.identityId } };
    }
  });

  // deliberate REST deviation: DELETE carries a body identifying the folder, consistent with the
  // user folder-access routes and DELETE /:projectId/memberships
  server.route({
    method: "DELETE",
    url: "/identities/:identityId/secret-folder-access",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      hide: true,
      operationId: "deleteIdentityFolderAccess",
      tags: [ApiDocsTags.FolderAccess],
      description: "Revoke a machine identity's access to a folder.",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: identityFolderAccessParamsSchema,
      body: z.object(folderAccessFolderFields(FOLDER_ACCESS.DELETE)),
      response: {
        200: z.object({
          folderAccess: identityFolderAccessResponseSchema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      const { folderAccess } = await server.services.folderPermission.deleteFolderGrant({
        actor: req.actor,
        projectId: req.params.projectId,
        environmentSlug: req.body.environmentSlug,
        secretPath: req.body.secretPath,
        target: { actorId: req.params.identityId, actorType: ActorType.IDENTITY }
      });

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        orgId: req.actor.orgId,
        projectId: req.params.projectId,
        event: {
          type: EventType.DELETE_SECRET_FOLDER_ACCESS,
          metadata: toSecretFolderAccessAuditMetadata(folderAccess, { identityId: req.params.identityId })
        }
      });

      void server.services.telemetry.sendPostHogEvents({
        event: PostHogEventTypes.FolderAccessGrantDeleted,
        distinctId: getTelemetryDistinctId(req),
        organizationId: req.actor.orgId,
        properties: {
          projectId: req.params.projectId,
          actorType: ActorType.IDENTITY,
          permission: folderAccess.permission,
          isTemporary: folderAccess.isTemporary,
          isPermissionRecursive: folderAccess.isPermissionRecursive
        }
      });

      return { folderAccess: { ...folderAccess, identityId: req.params.identityId } };
    }
  });

  server.route({
    method: "GET",
    url: "/identities/:identityId/secret-folder-access",
    config: {
      rateLimit: readLimit
    },
    schema: {
      hide: true,
      operationId: "listIdentityFolderAccess",
      tags: [ApiDocsTags.FolderAccess],
      description: "List every folder a machine identity has been granted access on in a project.",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        projectId: z.string().trim().min(1).max(64).describe(FOLDER_ACCESS.LIST_IDENTITY_GRANTS.projectId),
        identityId: z.string().uuid().describe(FOLDER_ACCESS.LIST_IDENTITY_GRANTS.identityId)
      }),
      response: {
        200: z.object({
          folderAccess: identityFolderAccessResponseSchema.array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      const { folderAccess } = await server.services.folderPermission.listActorFolderGrants({
        actor: req.actor,
        projectId: req.params.projectId,
        target: { actorId: req.params.identityId, actorType: ActorType.IDENTITY }
      });

      return { folderAccess: folderAccess.map((grant) => ({ ...grant, identityId: req.params.identityId })) };
    }
  });

  server.route({
    method: "GET",
    url: "/secret-folder-access/identities",
    config: {
      rateLimit: readLimit
    },
    schema: {
      hide: true,
      operationId: "listFolderAccessIdentities",
      tags: [ApiDocsTags.FolderAccess],
      description:
        "List the machine identities of a project split by whether they have access on a folder, with the project roles that grant it.",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        projectId: z.string().trim().min(1).max(64).describe(FOLDER_ACCESS.LIST_IDENTITIES.projectId)
      }),
      querystring: z.object({
        ...folderAccessFolderFields(FOLDER_ACCESS.LIST_IDENTITIES),
        offset: z.coerce.number().int().min(0).default(0).describe(FOLDER_ACCESS.LIST_IDENTITIES.offset),
        limit: z.coerce.number().int().min(1).max(100).default(50).describe(FOLDER_ACCESS.LIST_IDENTITIES.limit),
        search: z.string().trim().max(64).optional().describe(FOLDER_ACCESS.LIST_IDENTITIES.search)
      }),
      response: {
        200: z.object({
          identities: SanitizedFolderAccessIdentitySchema.array().describe(FOLDER_ACCESS.LIST_IDENTITIES.identities),
          identitiesWithoutAccess: SanitizedFolderAccessIdentitySchema.array().describe(
            FOLDER_ACCESS.LIST_IDENTITIES.identitiesWithoutAccess
          ),
          totalCount: z.number().describe(FOLDER_ACCESS.LIST_IDENTITIES.totalCount)
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) =>
      server.services.folderPermission.listFolderAccessIdentities({
        actor: req.actor,
        projectId: req.params.projectId,
        environmentSlug: req.query.environmentSlug,
        secretPath: req.query.secretPath,
        limit: req.query.limit,
        offset: req.query.offset,
        search: req.query.search
      })
  });
};
