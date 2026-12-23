import { z } from "zod";

import { OrganizationsSchema, OrgMembershipsSchema, OrgMembershipStatus } from "@app/db/schemas";
import { PostHogEventTypes } from "@app/domains/lib/telemetry";
import { ADMIN_ORGANIZATIONS } from "@app/lib/api-docs";
import { ActorType, AuthMode } from "@app/lib/auth/actor-types";
import { TPrincipal } from "@app/lib/auth/principal";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { GenericResourceNameSchema } from "@app/server/lib/schemas";
import { verifyInstanceAdmin } from "@app/server/plugins/auth/superAdmin";

import { TInstanceOrganizationRouterDeps } from "./types";

// A machine identity can be an instance admin too, and has no user id.
const findUserId = ({ type, id }: TPrincipal) => (type === ActorType.USER ? id : undefined);

const toMembershipResponse = <T extends { status?: string | null }>(membership: T) => ({
  ...membership,
  status: membership.status || OrgMembershipStatus.Accepted
});

// Mounted at /api/v1/admin. Create, delete and remove member still run legacy flows, through organizationFlows.
export const registerInstanceOrganizationRouter = async (
  server: FastifyZodProvider,
  { instanceOrganizationService, invitationResends, organizationFlows, telemetry }: TInstanceOrganizationRouterDeps
) => {
  server.route({
    method: "POST",
    url: "/organization-management/organizations",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "createAdminOrganization",
      body: z.object({
        name: GenericResourceNameSchema,
        inviteAdminEmails: z.string().email().array().min(1)
      }),
      response: {
        200: z.object({
          organization: OrganizationsSchema
        })
      }
    },
    onRequest: verifyInstanceAdmin([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const organization = await organizationFlows.createOrganization({
        ...req.body,
        inviterUserId: findUserId(req.actor.principal)
      });

      telemetry.record(req, {
        event: PostHogEventTypes.OrganizationCreated,
        organizationId: organization.id,
        properties: { name: organization.name }
      });

      return { organization };
    }
  });

  server.route({
    method: "DELETE",
    url: "/organization-management/organizations/:organizationId",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "deleteAdminOrganization",
      params: z.object({
        organizationId: z.string()
      }),
      response: {
        200: z.object({
          organization: OrganizationsSchema
        })
      }
    },
    onRequest: verifyInstanceAdmin([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => ({
      organization: await organizationFlows.deleteOrganization(req.params.organizationId)
    })
  });

  server.route({
    method: "DELETE",
    url: "/organization-management/organizations/:organizationId/memberships/:membershipId",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "deleteAdminOrganizationMembership",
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
      const organizationMembership = await organizationFlows.removeMember({
        organizationId: req.params.organizationId,
        membershipId: req.params.membershipId,
        removedByUserId: findUserId(req.actor.principal)
      });

      return { organizationMembership: toMembershipResponse(organizationMembership) };
    }
  });

  server.route({
    method: "GET",
    url: "/organization-management/organizations",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listAdminOrganizations",
      querystring: z.object({
        searchTerm: z.string().default("").describe(ADMIN_ORGANIZATIONS.LIST.searchTerm),
        offset: z.coerce.number().int().min(0).default(0).describe(ADMIN_ORGANIZATIONS.LIST.offset),
        limit: z.coerce.number().int().min(1).max(100).default(20).describe(ADMIN_ORGANIZATIONS.LIST.limit)
      }),
      response: {
        200: z.object({
          organizations: z
            .object({
              id: z.string().uuid().describe(ADMIN_ORGANIZATIONS.LIST.id),
              name: z.string().describe(ADMIN_ORGANIZATIONS.LIST.name),
              slug: z.string().describe(ADMIN_ORGANIZATIONS.LIST.slug),
              memberCount: z.number().int().describe(ADMIN_ORGANIZATIONS.LIST.memberCount),
              projectCount: z.number().int().describe(ADMIN_ORGANIZATIONS.LIST.projectCount),
              hasAcceptedAdmin: z.boolean().describe(ADMIN_ORGANIZATIONS.LIST.hasAcceptedAdmin),
              isMember: z.boolean().describe(ADMIN_ORGANIZATIONS.LIST.isMember)
            })
            .array()
            .describe(ADMIN_ORGANIZATIONS.LIST.organizations),
          total: z.number().describe(ADMIN_ORGANIZATIONS.LIST.total)
        })
      }
    },
    onRequest: verifyInstanceAdmin([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const { organizations, totalCount } = await instanceOrganizationService.listOrganizations({
        search: req.query.searchTerm || undefined,
        offset: req.query.offset,
        limit: req.query.limit,
        viewerUserId: findUserId(req.actor.principal)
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
        organizationId: z.string().uuid().describe(ADMIN_ORGANIZATIONS.LIST_MEMBERS.organizationId)
      }),
      response: {
        200: z.object({
          members: z
            .object({
              user: z
                .object({
                  id: z.string().describe(ADMIN_ORGANIZATIONS.LIST_MEMBERS.userId),
                  email: z.string().nullable().describe(ADMIN_ORGANIZATIONS.LIST_MEMBERS.email),
                  username: z.string().describe(ADMIN_ORGANIZATIONS.LIST_MEMBERS.username),
                  firstName: z.string().nullable().describe(ADMIN_ORGANIZATIONS.LIST_MEMBERS.firstName),
                  lastName: z.string().nullable().describe(ADMIN_ORGANIZATIONS.LIST_MEMBERS.lastName)
                })
                .describe(ADMIN_ORGANIZATIONS.LIST_MEMBERS.user),
              membershipId: z.string().describe(ADMIN_ORGANIZATIONS.LIST_MEMBERS.membershipId),
              status: z.string().nullable().describe(ADMIN_ORGANIZATIONS.LIST_MEMBERS.status),
              role: z.string().describe(ADMIN_ORGANIZATIONS.LIST_MEMBERS.role),
              roleId: z.string().nullable().describe(ADMIN_ORGANIZATIONS.LIST_MEMBERS.roleId)
            })
            .array()
            .describe(ADMIN_ORGANIZATIONS.LIST_MEMBERS.members)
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
      return { organizationMembership: toMembershipResponse(organizationMembership) };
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
        adminUserId: findUserId(req.actor.principal)
      });

      return { organizationMembership: toMembershipResponse(organizationMembership) };
    }
  });
};
