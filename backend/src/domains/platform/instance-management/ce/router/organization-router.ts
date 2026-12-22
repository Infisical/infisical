import { z } from "zod";

import { OrgMembershipsSchema, OrgMembershipStatus } from "@app/db/schemas";
import { AuthMode } from "@app/lib/auth/actor-types";
import { writeLimit } from "@app/server/config/rateLimiter";
import { verifyInstanceAdmin } from "@app/server/plugins/auth/superAdmin";

import { TInstanceOrganizationRouterDeps } from "./types";

// Mounted at /api/v1/admin beside the legacy admin router, which keeps the organization routes whose flows are still
// legacy.
export const registerInstanceOrganizationRouter = async (
  server: FastifyZodProvider,
  { instanceOrganizationService, invitationResends }: TInstanceOrganizationRouterDeps
) => {
  server.route({
    method: "POST",
    url: "/organization-management/organizations/:organizationId/access",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "joinAdminOrganization",
      params: z.object({
        organizationId: z.string()
      }),
      response: {
        200: z.object({
          organizationMembership: OrgMembershipsSchema
        })
      }
    },
    onRequest: verifyInstanceAdmin([AuthMode.JWT]),
    handler: async (req) => {
      const organizationMembership = await instanceOrganizationService.joinOrganization({
        userId: req.actor.principal.id,
        orgId: req.params.organizationId
      });
      return {
        organizationMembership: {
          ...organizationMembership,
          status: organizationMembership?.status || OrgMembershipStatus.Accepted
        }
      };
    }
  });

  server.route({
    method: "POST",
    url: "/organization-management/organizations/:organizationId/memberships/:membershipId/resend-invite",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "resendAdminOrganizationInvite",
      params: z.object({
        organizationId: z.string(),
        membershipId: z.string()
      }),
      response: {
        200: z.object({
          organizationMembership: OrgMembershipsSchema
        })
      }
    },
    onRequest: verifyInstanceAdmin([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const organizationMembership = await invitationResends.resendInvitationAsServerAdmin({
        orgId: req.params.organizationId,
        membershipId: req.params.membershipId,
        adminUserId: req.actor.principal.id
      });

      return {
        organizationMembership: {
          ...organizationMembership,
          status: organizationMembership?.status || OrgMembershipStatus.Accepted
        }
      };
    }
  });
};
