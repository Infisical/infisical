import { z } from "zod";

import { AccessScope } from "@app/db/schemas";
import { EventType } from "@app/ee/services/audit-log/audit-log-types";
import { ApiDocsTags } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { writeLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

// Unlinking a group from an organization. Listing, linking, reading and updating are served by the Organizations
// domain (registerOrgGroupMembershipRouter); the unlink stays here because it runs legacy cleanup in its transaction.
export const registerOrganizationMembershipsRouter = async (server: FastifyZodProvider) => {
  server.route({
    method: "DELETE",
    url: "/memberships/groups/:groupId",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      hide: false,
      operationId: "deleteOrganizationGroupMembership",
      tags: [ApiDocsTags.Groups],
      description:
        "Unlink a group from the current organization. Only applicable in sub-organizations where the group is linked; cannot be used in the organization that owns the group.",
      security: [{ bearerAuth: [] }],
      params: z.object({
        groupId: z.string().uuid()
      }),
      response: {
        200: z.object({
          groupMembership: z.object({
            id: z.string().uuid(),
            groupId: z.string().uuid(),
            orgId: z.string(),
            createdAt: z.date(),
            updatedAt: z.date()
          })
        })
      }
    },
    handler: async (req) => {
      const { membership, group } = await server.services.membershipGroup.deleteMembership({
        scopeData: { scope: AccessScope.Organization, orgId: req.actor.orgId },
        actor: req.actor,
        selector: { groupId: req.params.groupId }
      });

      // this endpoint is only possible in suborg
      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        orgId: req.actor.orgId,
        event: {
          type: EventType.UNLINK_GROUP_FROM_SUB_ORG,
          metadata: {
            groupId: req.params.groupId,
            groupName: group.name
          }
        }
      });

      return {
        groupMembership: {
          ...membership,
          groupId: req.params.groupId,
          orgId: req.actor.orgId
        }
      };
    }
  });
};
