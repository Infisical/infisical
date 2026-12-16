import { z } from "zod";

import { AccessScope } from "@app/db/schemas";
import { EventType } from "@app/ee/services/audit-log/audit-log-types";
import { ApiDocsTags, ORG_IDENTITY_MEMBERSHIP } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { writeLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

const sanitizedOrgIdentityMembershipSchema = z.object({
  id: z.string().uuid(),
  orgId: z.string(),
  identityId: z.string().uuid(),
  createdAt: z.date(),
  updatedAt: z.date()
});

// Removal only, since it cleans up across domains. Org Management serves the other /identity-memberships routes.
export const registerIdentityOrgMembershipRemovalRouter = async (server: FastifyZodProvider) => {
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
        identityMembership: { ...membership, identityId: req.params.identityId, orgId: req.actor.orgId }
      };
    }
  });
};
