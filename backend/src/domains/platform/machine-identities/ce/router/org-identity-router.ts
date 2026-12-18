import { z } from "zod";

import { IdentitiesSchema } from "@app/db/schemas";
import { EventType } from "@app/domains/platform/audit-log/ce/module";
import { ApiDocsTags, IDENTITIES } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { auditSafeText } from "@app/server/lib/schemas";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { identityMetadataInputSchema, identityMetadataResponseSchema } from "./helpers/identity-metadata-schema";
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
  authMethods: z.array(z.string()).optional(),
  metadata: z.array(identityMetadataResponseSchema).optional()
});

// Mounted at /api/v1/organization: identities the actor's org owns.
export const registerOrgIdentityRouter = async (
  server: FastifyZodProvider,
  { identityService, auditLogRecorderService }: TMachineIdentitiesRouterDeps
) => {
  server.route({
    method: "POST",
    url: "/identities",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    schema: {
      operationId: "createOrganizationMachineIdentity",
      tags: [ApiDocsTags.Identities],
      description: "Create an identity",
      security: [{ bearerAuth: [] }],
      body: z.object({
        name: auditSafeText(z.string().trim().min(1).max(255)).describe(IDENTITIES.CREATE.name),
        hasDeleteProtection: z.boolean().default(false).describe(IDENTITIES.CREATE.hasDeleteProtection),
        isDisabled: z.boolean().optional().describe(IDENTITIES.CREATE.isDisabled),
        metadata: z.array(identityMetadataInputSchema).optional().describe(IDENTITIES.CREATE.metadata)
      }),
      response: {
        200: z.object({
          identity: sanitizedIdentitySchema
        })
      }
    },
    handler: async (req) => {
      const identity = await identityService.createOrgIdentity({
        actor: req.actor,
        name: req.body.name,
        hasDeleteProtection: req.body.hasDeleteProtection,
        isDisabled: req.body.isDisabled,
        metadata: req.body.metadata
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.CREATE_IDENTITY,
          metadata: {
            identityId: identity.id,
            name: req.body.name,
            hasDeleteProtection: req.body.hasDeleteProtection,
            isDisabled: req.body.isDisabled,
            metadata: req.body.metadata
          }
        }
      });

      return { identity };
    }
  });

  server.route({
    method: "PATCH",
    url: "/identities/:identityId",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    schema: {
      operationId: "updateOrganizationMachineIdentity",
      tags: [ApiDocsTags.Identities],
      description: "Update an identity",
      security: [{ bearerAuth: [] }],
      params: z.object({
        identityId: z.string().trim().describe(IDENTITIES.UPDATE.identityId)
      }),
      body: z.object({
        name: z.string().trim().min(1).max(255).optional().describe(IDENTITIES.UPDATE.name),
        hasDeleteProtection: z.boolean().optional().describe(IDENTITIES.UPDATE.hasDeleteProtection),
        metadata: z.array(identityMetadataInputSchema).optional().describe(IDENTITIES.UPDATE.metadata)
      }),
      response: {
        200: z.object({
          identity: sanitizedIdentitySchema
        })
      }
    },
    handler: async (req) => {
      const identity = await identityService.updateOrgIdentity({
        actor: req.actor,
        identityId: req.params.identityId,
        name: req.body.name,
        hasDeleteProtection: req.body.hasDeleteProtection,
        metadata: req.body.metadata
      });

      await auditLogRecorderService.record(req.actor, {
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
    url: "/identities/:identityId/status",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    schema: {
      operationId: "updateOrganizationMachineIdentityStatus",
      tags: [ApiDocsTags.Identities],
      description: "Disable or enable an identity",
      security: [{ bearerAuth: [] }],
      params: z.object({
        identityId: z.string().trim().uuid().describe(IDENTITIES.UPDATE_STATUS.identityId)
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
      const identity = await identityService.setOrgIdentityDisabled({
        actor: req.actor,
        identityId: req.params.identityId,
        isDisabled: req.body.isDisabled
      });

      await auditLogRecorderService.record(req.actor, {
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
    url: "/identities/:identityId",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    schema: {
      operationId: "deleteOrganizationMachineIdentity",
      tags: [ApiDocsTags.Identities],
      description: "Delete an identity",
      security: [{ bearerAuth: [] }],
      params: z.object({
        identityId: z.string().trim().describe(IDENTITIES.DELETE.identityId)
      }),
      response: {
        200: z.object({
          identity: sanitizedIdentitySchema
        })
      }
    },
    handler: async (req) => {
      const identity = await identityService.deleteOrgIdentity({
        actor: req.actor,
        identityId: req.params.identityId
      });

      await auditLogRecorderService.record(req.actor, {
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
    url: "/identities/:identityId",
    config: {
      rateLimit: readLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    schema: {
      operationId: "getOrganizationMachineIdentityById",
      tags: [ApiDocsTags.Identities],
      description: "Get an identity by ID",
      security: [{ bearerAuth: [] }],
      params: z.object({
        identityId: z.string().trim().describe(IDENTITIES.GET_BY_ID.identityId)
      }),
      response: {
        200: z.object({
          identity: sanitizedIdentitySchema
        })
      }
    },
    handler: async (req) => {
      const identity = await identityService.getOrgIdentity({
        actor: req.actor,
        identityId: req.params.identityId
      });
      return { identity };
    }
  });

  server.route({
    method: "GET",
    url: "/identities",
    config: {
      rateLimit: readLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    schema: {
      operationId: "listOrganizationMachineIdentities",
      tags: [ApiDocsTags.Identities],
      description: "List identities",
      security: [{ bearerAuth: [] }],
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
      const { docs: identities, count: totalCount } = await identityService.listOrgIdentities({
        actor: req.actor,
        offset: req.query.offset,
        limit: req.query.limit,
        search: req.query.search
      });
      return { identities, totalCount };
    }
  });
};
