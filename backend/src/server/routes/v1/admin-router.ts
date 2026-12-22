import { z } from "zod";

import { IdentitiesSchema, OrganizationsSchema, OrgMembershipsSchema, OrgMembershipStatus } from "@app/db/schemas";
import { InstanceSetupPlan } from "@app/domains/platform/instance-management/ce/module";
import { AuthMode } from "@app/lib/auth/actor-types";
import { getConfig } from "@app/lib/config/env";
import { InternalServerError } from "@app/lib/errors";
import { PasswordPolicySchema } from "@app/lib/validator/password-policy";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { addAuthOriginDomainCookie, setRefreshTokenCookie } from "@app/server/lib/cookie";
import { GenericResourceNameSchema } from "@app/server/lib/schemas";
import { getTelemetryDistinctId } from "@app/server/lib/telemetry";
import { verifyInstanceAdmin } from "@app/server/plugins/auth/superAdmin";
import { PostHogEventTypes } from "@app/services/telemetry/telemetry-types";

import { SanitizedUserSchema } from "../sanitizedSchemas";

const SuperAdminSchema = SanitizedUserSchema.extend({
  superAdmin: z.boolean().optional().nullable()
});

// Awaits only the first event, as both setup routes always have.
const recordInstanceSetup = async (
  server: FastifyZodProvider,
  {
    plan,
    user,
    organization
  }: {
    plan: InstanceSetupPlan;
    user: { id: string; username: string; email?: string | null; firstName?: string | null; lastName?: string | null };
    organization: { id: string; name: string };
  }
) => {
  const { telemetry } = server.services;
  const distinctId = user.username ?? "";
  const email = user.email ?? "";

  await telemetry.sendPostHogEvents({
    event: PostHogEventTypes.AdminInit,
    distinctId,
    properties: { username: user.username, email, lastName: user.lastName || "", firstName: user.firstName || "" }
  });
  void telemetry.sendPostHogEvents({
    event: PostHogEventTypes.UserSignedUp,
    distinctId,
    properties: { username: user.username, email, signupMethod: plan.signupMethod }
  });
  void telemetry.sendPostHogEvents({
    event: PostHogEventTypes.OrganizationCreated,
    distinctId,
    organizationId: organization.id,
    properties: { name: organization.name }
  });

  const identifyAs = user.username ?? user.email ?? "";
  if (identifyAs) {
    void telemetry.identifyUser(
      identifyAs,
      {
        email: user.email ?? undefined,
        username: user.username,
        userId: user.id,
        firstName: user.firstName ?? undefined,
        lastName: user.lastName ?? undefined,
        superAdmin: true
      },
      { skipDedup: true }
    );
  }
};

export const registerAdminRouter = async (server: FastifyZodProvider) => {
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
        offset: z.coerce.number().default(0),
        limit: z.coerce.number().max(100).default(20)
      }),
      response: {
        200: z.object({
          organizations: OrganizationsSchema.extend({
            members: z
              .object({
                user: z.object({
                  id: z.string(),
                  email: z.string().nullish(),
                  username: z.string(),
                  firstName: z.string().nullish(),
                  lastName: z.string().nullish()
                }),
                membershipId: z.string(),
                role: z.string(),
                roleId: z.string().nullish(),
                status: z.string().nullish()
              })
              .array(),
            projects: z
              .object({
                name: z.string(),
                id: z.string(),
                slug: z.string(),
                createdAt: z.date()
              })
              .array()
          }).array(),
          total: z.number()
        })
      }
    },
    onRequest: verifyInstanceAdmin([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const result = await server.services.instanceOrganization.listOrganizations({
        ...req.query
      });

      return result;
    }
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
      const organizationMembership = await server.services.instanceOrganization.removeMember({
        organizationId: req.params.organizationId,
        membershipId: req.params.membershipId,
        actor: req.actor.principal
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
    handler: async (req) => {
      const organization = await server.services.orgDeletion.deleteOrganization(req.params.organizationId);

      return {
        organization
      };
    }
  });

  server.route({
    method: "DELETE",
    url: "/user-management/users/:userId",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "deleteAdminUser",
      params: z.object({
        userId: z.string()
      }),
      response: {
        200: z.object({
          users: SuperAdminSchema
        })
      }
    },
    onRequest: verifyInstanceAdmin([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const [users] = await server.services.instanceUser.deleteUsers({ userId: req.params.userId });

      return {
        users
      };
    }
  });

  server.route({
    method: "DELETE",
    url: "/user-management/users",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "deleteAdminUsers",
      body: z.object({
        userIds: z.string().array()
      }),
      response: {
        200: z.object({
          users: SuperAdminSchema.array()
        })
      }
    },
    onRequest: verifyInstanceAdmin([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const users = await server.services.instanceUser.deleteUsers({ userIds: req.body.userIds });

      return {
        users
      };
    }
  });

  server.route({
    method: "POST",
    url: "/signup",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "adminSignUp",
      body: z.object({
        email: z.string().email().trim(),
        password: PasswordPolicySchema,
        firstName: z.string().trim().min(1),
        lastName: z.string().trim().optional(),
        organizationName: GenericResourceNameSchema.optional(),
        setupToken: z.string().trim().max(32).optional()
      }),
      response: {
        200: z.object({
          message: z.string(),
          user: SanitizedUserSchema,
          organization: OrganizationsSchema,
          token: z.string(),
          new: z.string()
        })
      }
    },
    handler: async (req, res) => {
      const appCfg = getConfig();
      const plan = InstanceSetupPlan.forConsole({
        ...req.body,
        defaultOrganizationName: appCfg.INITIAL_ORGANIZATION_NAME
      });
      const { user, organization, tokens } = await server.services.instanceSetup.setUp({
        plan,
        client: { ip: req.realIp, userAgent: req.headers["user-agent"] || "" }
      });
      if (!tokens) throw new InternalServerError({ message: "Setting up from the console did not sign the admin in" });
      await recordInstanceSetup(server, { plan, user, organization });

      setRefreshTokenCookie(res, tokens.refresh, appCfg.HTTPS_ENABLED);

      addAuthOriginDomainCookie(res);

      return {
        message: "Successfully set up admin account",
        user,
        token: tokens.access,
        organization,
        new: "123"
      };
    }
  });

  server.route({
    method: "POST",
    url: "/bootstrap",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      hide: false,
      operationId: "adminBootstrap",
      body: z.object({
        email: z.string().email().trim().min(1),
        password: z.string().trim().min(1),
        organization: z.string().trim().min(1),
        setupToken: z.string().trim().max(32).optional()
      }),
      response: {
        200: z.object({
          message: z.string(),
          user: SanitizedUserSchema.pick({
            username: true,
            firstName: true,
            lastName: true,
            email: true,
            id: true
          }).extend({
            superAdmin: z.boolean().optional().nullable()
          }),
          organization: OrganizationsSchema.pick({
            id: true,
            name: true,
            slug: true
          }),
          identity: IdentitiesSchema.pick({
            id: true,
            name: true
          }).extend({
            credentials: z.object({
              token: z.string()
            }) // would just be Token AUTH for now
          })
        })
      }
    },
    handler: async (req) => {
      const plan = InstanceSetupPlan.forBootstrap({
        email: req.body.email,
        password: req.body.password,
        organizationName: req.body.organization,
        setupToken: req.body.setupToken
      });
      const { user, organization, adminIdentity } = await server.services.instanceSetup.setUp({
        plan,
        client: { ip: req.realIp, userAgent: req.headers["user-agent"] || "" }
      });
      if (!adminIdentity) throw new InternalServerError({ message: "Bootstrapping created no admin identity" });
      await recordInstanceSetup(server, { plan, user, organization });

      return {
        message: "Successfully bootstrapped instance",
        user,
        organization,
        identity: { ...adminIdentity.identity.toJSON(), credentials: { token: adminIdentity.accessToken } }
      };
    }
  });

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
      const organization = await server.services.instanceOrganization.createOrganization({
        ...req.body,
        inviterUserId: req.actor.principal.id
      });

      void server.services.telemetry.sendPostHogEvents({
        event: PostHogEventTypes.OrganizationCreated,
        distinctId: getTelemetryDistinctId(req),
        organizationId: organization.id,
        properties: {
          name: organization.name
        }
      });

      return { organization };
    }
  });
};
