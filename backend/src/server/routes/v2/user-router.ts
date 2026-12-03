import { z } from "zod";

import { USERS } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit, smtpRateLimit, writeLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { SanitizedUserSchema } from "../sanitizedSchemas";

const DeletionEligibilityOrgSchema = z.object({
  id: z.string().describe(USERS.GET_DELETION_ELIGIBILITY.organization.id),
  name: z.string().describe(USERS.GET_DELETION_ELIGIBILITY.organization.name)
});

export const registerUserRouter = async (server: FastifyZodProvider) => {
  server.route({
    method: "POST",
    url: "/me/emails/code",
    config: {
      rateLimit: smtpRateLimit({
        keyGenerator: (req) => (req.body as { username?: string })?.username?.trim().substring(0, 100) || req.realIp
      })
    },
    schema: {
      operationId: "sendEmailVerificationCode",
      body: z.object({
        token: z.string().trim()
      }),
      response: {
        200: z.object({})
      }
    },
    handler: async (req) => {
      await server.services.user.sendEmailVerificationCode(req.body.token);
      return {};
    }
  });

  server.route({
    method: "POST",
    url: "/me/email-change/otp",
    config: {
      rateLimit: smtpRateLimit({
        keyGenerator: (req) => req.actor.id
      })
    },
    schema: {
      operationId: "requestEmailChangeOtp",
      body: z.object({
        newEmail: z.string().email().trim()
      }),
      response: {
        200: z.object({
          success: z.boolean(),
          message: z.string()
        })
      }
    },
    preHandler: verifyAuth([AuthMode.JWT], { requireOrg: false }),
    handler: async (req) => {
      const result = await server.services.user.requestEmailChangeOTP({
        userId: req.actor.id,
        newEmail: req.body.newEmail
      });
      return result;
    }
  });

  server.route({
    method: "POST",
    url: "/me/email-change/verify-current",
    config: {
      rateLimit: smtpRateLimit({
        keyGenerator: (req) => req.actor.id
      })
    },
    schema: {
      operationId: "verifyCurrentEmailOtp",
      body: z.object({
        otpCode: z.string().trim().length(6)
      }),
      response: {
        200: z.object({
          success: z.boolean(),
          newEmail: z.string()
        })
      }
    },
    preHandler: verifyAuth([AuthMode.JWT], { requireOrg: false }),
    handler: async (req) => {
      const result = await server.services.user.verifyCurrentEmailOTP({
        userId: req.actor.id,
        otpCode: req.body.otpCode
      });
      return result;
    }
  });

  server.route({
    method: "PATCH",
    url: "/me/email",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "updateUserEmail",
      body: z.object({
        newEmail: z.string().email().trim(),
        otpCode: z.string().trim().length(6)
      }),
      response: {
        200: z.object({
          user: SanitizedUserSchema
        })
      }
    },
    preHandler: verifyAuth([AuthMode.JWT], { requireOrg: false }),
    handler: async (req) => {
      const user = await server.services.user.updateUserEmail({
        userId: req.actor.id,
        newEmail: req.body.newEmail,
        otpCode: req.body.otpCode
      });
      return { user };
    }
  });

  server.route({
    method: "GET",
    url: "/me/deletion-eligibility",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "getMyDeletionEligibility",
      response: {
        200: z.object({
          deletionEligibility: z.object({
            canDelete: z.boolean().describe(USERS.GET_DELETION_ELIGIBILITY.canDelete),
            isOnlyServerAdmin: z.boolean().describe(USERS.GET_DELETION_ELIGIBILITY.isOnlyServerAdmin),
            lastMemberOrganizations: DeletionEligibilityOrgSchema.array().describe(
              USERS.GET_DELETION_ELIGIBILITY.lastMemberOrganizations
            ),
            lastAdminOrganizations: DeletionEligibilityOrgSchema.array().describe(
              USERS.GET_DELETION_ELIGIBILITY.lastAdminOrganizations
            )
          })
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      const deletionEligibility = await server.services.user.getMyDeletionEligibility(req.actor.id);
      return { deletionEligibility };
    }
  });

  server.route({
    method: "DELETE",
    url: "/me",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "deleteUser",
      querystring: z.object({
        lastMemberOrganizationIds: z
          .string()
          .max(3800)
          .transform((value) => [...new Set(value.split(",").map((id) => id.trim()))])
          .pipe(z.array(z.string().uuid()).max(100))
          .optional()
          .describe(USERS.DELETE.lastMemberOrganizationIds)
      }),
      response: {
        200: z.object({
          user: SanitizedUserSchema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      const user = await server.services.user.deleteUser(req.actor.id, {
        actor: req.actor,
        lastMemberOrganizationIds: req.query.lastMemberOrganizationIds
      });
      return { user };
    }
  });
};
