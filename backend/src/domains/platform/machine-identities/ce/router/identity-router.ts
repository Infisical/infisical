import { z } from "zod";

import { IdentitiesSchema, OrgMembershipRole } from "@app/db/schemas";
import { TelemetryEventType } from "@app/domains/lib/telemetry";
import { EventType } from "@app/domains/platform/audit-log-core/ce/module";
import { ApiDocsTags, IDENTITIES } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { identityCreationLimit, readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { auditSafeText } from "@app/server/lib/schemas";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { identityMetadataListInputSchema } from "./helpers/identity-metadata-schema";
import { TMachineIdentitiesRouterDeps } from "./types";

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
        isDisabled: z.boolean().optional().describe(IDENTITIES.CREATE.isDisabled),
        metadata: identityMetadataListInputSchema.optional()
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
        isDisabled: req.body.isDisabled,
        metadata: req.body.metadata
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.CREATE_IDENTITY,
          metadata: {
            name: identity.name,
            hasDeleteProtection: identity.hasDeleteProtection,
            isDisabled: identity.isDisabled,
            identityId: identity.id
          }
        }
      });
      telemetry.record(req, {
        event: TelemetryEventType.MachineIdentityCreated,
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
        metadata: identityMetadataListInputSchema.optional()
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
        event: TelemetryEventType.MachineIdentityUpdated,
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
    method: "PATCH",
    url: "/:identityId/status",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      hide: false,
      operationId: "updateMachineIdentityStatus",
      tags: [ApiDocsTags.Identities],
      description: "Disable or enable a machine identity",
      security: [{ bearerAuth: [] }],
      params: z.object({
        identityId: z.string().trim().uuid().describe(IDENTITIES.UPDATE_STATUS.identityId)
      }),
      body: z.object({
        isDisabled: z.boolean().describe(IDENTITIES.UPDATE_STATUS.isDisabled)
      }),
      response: {
        200: z.object({
          identity: IdentitiesSchema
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
