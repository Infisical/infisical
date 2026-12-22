import { z } from "zod";

import { IdentitiesSchema, OrganizationsSchema } from "@app/db/schemas";
import { PasswordPolicySchema } from "@app/lib/validator/password-policy";
import { writeLimit } from "@app/server/config/rateLimiter";
import { addAuthOriginDomainCookie, setRefreshTokenCookie } from "@app/server/lib/cookie";
import { GenericResourceNameSchema } from "@app/server/lib/schemas";
import { SanitizedUserSchema } from "@app/server/routes/sanitizedSchemas";

import { InstanceSetupPlan } from "../models/instance-setup-plan";
import { TInstanceSetupRouterDeps } from "./types";

// Mounted at /api/v1/admin. Both routes are open: setup happens before anyone can sign in, and the setup service
// refuses once the instance is set up. The flow still creates the org with legacy code, through instanceSetup.
export const registerInstanceSetupRouter = async (
  server: FastifyZodProvider,
  { instanceSetup, setupTelemetry, config }: TInstanceSetupRouterDeps
) => {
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
      const plan = InstanceSetupPlan.forConsole({
        ...req.body,
        defaultOrganizationName: config.defaultOrganizationName
      });
      const { user, organization, tokens } = await instanceSetup.setUp({
        plan,
        client: { ip: req.realIp, userAgent: req.headers["user-agent"] || "" }
      });
      // Can't happen: a console plan always signs the admin in.
      if (!tokens) throw new Error("Setting up from the console did not sign the admin in");
      await setupTelemetry.recordSetup({ plan, user, organization });

      setRefreshTokenCookie(res, tokens.refresh, config.secureCookies);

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
            })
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
      const { user, organization, adminIdentity } = await instanceSetup.setUp({
        plan,
        client: { ip: req.realIp, userAgent: req.headers["user-agent"] || "" }
      });
      // Can't happen: a bootstrap plan always creates the admin identity.
      if (!adminIdentity) throw new Error("Bootstrapping created no admin identity");
      await setupTelemetry.recordSetup({ plan, user, organization });

      return {
        message: "Successfully bootstrapped instance",
        user,
        organization,
        identity: { ...adminIdentity.identity.toJSON(), credentials: { token: adminIdentity.accessToken } }
      };
    }
  });
};
