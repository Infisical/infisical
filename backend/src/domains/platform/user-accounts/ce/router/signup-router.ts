import { FastifyRequest } from "fastify";
import { z } from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { logger } from "@app/lib/logger";
import { normalizeEmail } from "@app/lib/validator";
import { authRateLimit, smtpRateLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";
import { SanitizedUserSchema } from "@app/server/routes/sanitizedSchemas";

import { TSignupService } from "../services/signup/service";

const OnboardingBodySchema = z.object({
  selectedProduct: z
    .enum(["secret-manager", "cert-manager", "kms", "secret-scanning", "pam", "agent-vault", "exploring"])
    .optional(),
  // An empty array means "just exploring".
  selectedProducts: z
    .enum(["secret-manager", "cert-manager", "kms", "secret-scanning", "pam", "agent-vault"])
    .array()
    .max(6)
    .optional(),
  launchDestination: z
    .enum(["secret-manager", "cert-manager", "kms", "secret-scanning", "pam", "agent-vault", "organization-overview"])
    .optional(),
  attributionSource: z.string().trim().max(512).optional()
});

export type TSignupOnboardingAnswers = z.infer<typeof OnboardingBodySchema>;

// The product analytics a signup's onboarding answers feed. The telemetry service lives outside the domains.
export type TSignupTelemetry = {
  recordOnboarding(req: FastifyRequest, input: TSignupOnboardingAnswers & { organizationId?: string }): void;
};

export type TSignupRouterDeps = {
  signupService: TSignupService;
  signupTelemetry: TSignupTelemetry;
};

const emailRateLimit = () =>
  smtpRateLimit({
    keyGenerator: (req) => {
      const email = (req.body as { email?: string })?.email;
      return email ? normalizeEmail(email).substring(0, 100) : req.realIp;
    }
  });

// /api/v3/signup: the email signup steps before the account is completed, and the onboarding answers after. Mounted
// beside the legacy router that keeps /complete-account.
export const registerSignupRouter = async (
  server: FastifyZodProvider,
  { signupService, signupTelemetry }: TSignupRouterDeps
) => {
  server.route({
    url: "/email/signup",
    method: "POST",
    config: {
      rateLimit: emailRateLimit()
    },
    schema: {
      operationId: "beginEmailSignupV3",
      body: z.object({
        email: z.string().trim().email().max(255),
        captchaToken: z.string().trim().max(5000).optional()
      }),
      response: {
        200: z.object({
          message: z.string(),
          cooldownSeconds: z.number()
        })
      }
    },
    handler: async (req) => {
      const { email } = req.body;
      const { cooldownSeconds } = await signupService.beginEmailSignup({
        email,
        ip: req.realIp,
        captchaToken: req.body.captchaToken
      });
      return { message: `Sent an email verification code to ${email}`, cooldownSeconds };
    }
  });

  server.route({
    url: "/email/verify",
    method: "POST",
    config: {
      rateLimit: emailRateLimit()
    },
    schema: {
      operationId: "verifyEmailSignupV3",
      body: z.object({
        email: z.string().trim().email().max(255),
        code: z.string().trim().length(6)
      }),
      response: {
        200: z.object({
          message: z.string(),
          token: z.string(),
          user: SanitizedUserSchema
        })
      }
    },
    handler: async (req) => {
      const { token, user } = await signupService.verifyEmailSignup({ email: req.body.email, code: req.body.code });
      return { message: "Successfully verified email", token, user: user.toJSON() };
    }
  });

  server.route({
    url: "/onboarding",
    method: "POST",
    config: {
      rateLimit: authRateLimit
    },
    schema: {
      operationId: "recordSignupOnboardingV3",
      body: OnboardingBodySchema,
      response: {
        200: z.object({
          message: z.string()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      const organizationId = req.actor.orgId;

      // Kept for SQL analytics beside the product events; a failed write must not take the events down with it.
      if (organizationId) {
        try {
          await signupService.recordOnboardingResponse({
            userId: req.actor.id,
            orgId: organizationId,
            selectedProducts: req.body.selectedProducts,
            launchDestination: req.body.launchDestination,
            attributionSource: req.body.attributionSource
          });
        } catch (err) {
          logger.error(err, "Failed to record signup onboarding response");
        }
      }

      signupTelemetry.recordOnboarding(req, { ...req.body, organizationId });
      return { message: "Onboarding response recorded" };
    }
  });
};
