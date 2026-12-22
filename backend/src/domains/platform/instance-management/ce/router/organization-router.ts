import { z } from "zod";

import { OrgMembershipsSchema, OrgMembershipStatus } from "@app/db/schemas";
import { ActorType, AuthMode } from "@app/lib/auth/actor-types";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { verifyInstanceAdmin } from "@app/server/plugins/auth/superAdmin";

import { TInstanceOrganizationRouterDeps } from "./types";

// Mounted at /api/v1/admin. The legacy admin router still has the org routes that run legacy flows (create, delete,
// remove member).
export const registerInstanceOrganizationRouter = async (
  server: FastifyZodProvider,
  { instanceOrganizationService, invitationResends }: TInstanceOrganizationRouterDeps
) => {
  server.route({
    method: "GET",
    url: "/organization-management/organizations",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listAdminOrganizations",
      querystring: z.object({
        searchTerm: z.string().default(""),
        offset: z.coerce.number().int().min(0).default(0),
        limit: z.coerce.number().int().min(1).max(100).default(20)
      }),
      response: {
        200: z.object({
          organizations: z
            .object({
              id: z.string().uuid(),
              name: z.string(),
              slug: z.string(),
              memberCount: z.number().int(),
              projectCount: z.number().int(),
              hasAcceptedAdmin: z.boolean(),
              isMember: z.boolean()
            })
            .array(),
          total: z.number()
        })
      }
    },
    onRequest: verifyInstanceAdmin([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const { organizations, totalCount } = await instanceOrganizationService.listOrganizations({
        search: req.query.searchTerm || undefined,
        offset: req.query.offset,
        limit: req.query.limit,
        viewerUserId: req.actor.principal.type === ActorType.USER ? req.actor.principal.id : undefined
      });
      return { organizations, total: totalCount };
    }
  });

  server.route({
    method: "GET",
    url: "/organization-management/organizations/:organizationId/memberships",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listAdminOrganizationMembers",
      params: z.object({
        organizationId: z.string().uuid()
      }),
      response: {
        200: z.object({
          members: z
            .object({
              user: z.object({
                id: z.string(),
                email: z.string().nullable(),
                username: z.string(),
                firstName: z.string().nullable(),
                lastName: z.string().nullable()
              }),
              membershipId: z.string(),
              status: z.string().nullable(),
              role: z.string(),
              roleId: z.string().nullable()
            })
            .array()
        })
      }
    },
    onRequest: verifyInstanceAdmin([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => ({
      members: await instanceOrganizationService.listOrganizationMembers(req.params.organizationId)
    })
  });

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
          status: organizationMembership.status || OrgMembershipStatus.Accepted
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
          status: organizationMembership.status || OrgMembershipStatus.Accepted
        }
      };
    }
  });
};
