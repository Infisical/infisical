import { z } from "zod";

import { SignUpRefusal } from "@app/domains/platform/instance-config-core/ce/module";
import { SIGNUP } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { getConfig } from "@app/lib/config/env";
import { BadRequestError, ForbiddenRequestError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";
import { normalizeEmail } from "@app/lib/validator";
import { PasswordPolicySchema } from "@app/lib/validator/password-policy";
import { authRateLimit, smtpRateLimit } from "@app/server/config/rateLimiter";
import { addAuthOriginDomainCookie } from "@app/server/lib/cookie";
import { GenericResourceNameSchema } from "@app/server/lib/schemas";
import { getTelemetryDistinctId } from "@app/server/lib/telemetry";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";
import { CompleteAccountType } from "@app/services/auth/auth-signup-type";
import { AttributionUrlSchema, SignupFirstTouchSchema } from "@app/services/telemetry/signup-attribution";
import { PostHogEventTypes, SignupAttributionType, SignupSource } from "@app/services/telemetry/telemetry-types";

import { SanitizedUserSchema } from "../sanitizedSchemas";

export const registerSignupRouter = async (server: FastifyZodProvider) => {
  server.route({
    url: "/email/signup",
    method: "POST",
    config: {
      rateLimit: smtpRateLimit({
        keyGenerator: (req) => {
          const email = (req.body as { email?: string })?.email;
          return email ? normalizeEmail(email).substring(0, 100) : req.realIp;
        }
      })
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

      const signUpPolicy = await server.services.instanceConfigService.getSignUpPolicy();
      const signUpRefusal = signUpPolicy.refusalFor(email);
      if (signUpRefusal === SignUpRefusal.Closed) {
        throw new ForbiddenRequestError({
          message: "Signup's are disabled"
        });
      }
      if (signUpRefusal === SignUpRefusal.DomainNotAllowed) {
        throw new ForbiddenRequestError({
          message: `Email with a domain (@${email.split("@")[1]}) is not supported`
        });
      }
      const { cooldownSeconds } = await server.services.signup.beginEmailSignupProcess({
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
      rateLimit: smtpRateLimit({
        keyGenerator: (req) => {
          const email = (req.body as { email?: string })?.email;
          return email ? normalizeEmail(email).substring(0, 100) : req.realIp;
        }
      })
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
      const signUpPolicy = await server.services.instanceConfigService.getSignUpPolicy();
      if (!signUpPolicy.isOpen()) {
        throw new ForbiddenRequestError({
          message: "Signup's are disabled"
        });
      }

      const { token, user } = await server.services.signup.verifyEmailSignup(req.body.email, req.body.code);
      return { message: "Successfully verified email", token, user };
    }
  });

  server.route({
    url: "/complete-account",
    method: "POST",
    config: {
      rateLimit: authRateLimit
    },
    schema: {
      operationId: "completeAccountSignupV3",
      body: z.discriminatedUnion("type", [
        z.object({
          type: z.literal(CompleteAccountType.Email),
          email: z.string().trim(),
          firstName: z.string().trim(),
          lastName: z.string().trim().optional(),
          attributionSource: z.string().trim().max(512).optional(),
          password: PasswordPolicySchema,
          organizationName: GenericResourceNameSchema.optional(),
          hubspotUtk: z.string().trim().max(512).optional(),
          firstTouch: SignupFirstTouchSchema.optional().describe(SIGNUP.COMPLETE_ACCOUNT.firstTouch),
          signupPageUri: AttributionUrlSchema.optional().describe(SIGNUP.COMPLETE_ACCOUNT.signupPageUri)
        }),
        z.object({
          type: z.literal(CompleteAccountType.Alias),
          code: z.string().trim(),
          hubspotUtk: z.string().trim().max(512).optional(),
          firstTouch: SignupFirstTouchSchema.optional().describe(SIGNUP.COMPLETE_ACCOUNT.firstTouch),
          signupPageUri: AttributionUrlSchema.optional().describe(SIGNUP.COMPLETE_ACCOUNT.signupPageUri)
        })
      ]),
      response: {
        200: z.object({
          message: z.string(),
          user: SanitizedUserSchema,
          token: z.string()
        })
      }
    },
    handler: async (req, res) => {
      const userAgent = req.headers["user-agent"];
      if (!userAgent) throw new BadRequestError({ message: "User agent header is required" });
      const appCfg = getConfig();

      const { user, accessToken, refreshToken, authMethod, organizationId, invitingOrgId, isInvitedUser } =
        await server.services.signup.completeAccount({
          ...req.body,
          ip: req.realIp,
          userAgent,
          authorization: req.headers.authorization as string
        });

      if (user.email) {
        void server.services.telemetry.sendLoopsEvent(user.email, user.firstName || "", user.lastName || "");
        void server.services.telemetry.sendHubSpotSignupEvent({
          email: user.email,
          signupMethod: isInvitedUser ? "invite" : authMethod,
          firstName: user.firstName || "",
          lastName: user.lastName || "",
          hubspotUtk: req.body.hubspotUtk,
          firstTouch: req.body.firstTouch,
          signupPageUri: req.body.signupPageUri,
          ipAddress: req.realIp
        });
      }

      const bodyAttributionSource = "attributionSource" in req.body ? req.body.attributionSource : undefined;
      let attributionType: SignupAttributionType | undefined;
      if (isInvitedUser) {
        attributionType = SignupAttributionType.SystemDerived;
      } else if (bodyAttributionSource) {
        attributionType = SignupAttributionType.UserProvided;
      }
      // Invited signups create no org of their own, so fall back to the inviting org. The
      // OrganizationCreated event below stays on `organizationId`, which is only set when one was created.
      const signupOrganizationId = organizationId ?? invitingOrgId;
      void server.services.telemetry.sendPostHogEvents({
        event: PostHogEventTypes.UserSignedUp,
        distinctId: user.username ?? "",
        ...(signupOrganizationId ? { organizationId: signupOrganizationId } : {}),
        properties: {
          username: user.username,
          email: user.email ?? "",
          attributionSource: isInvitedUser ? "Team Invite" : bodyAttributionSource,
          ...(attributionType ? { attributionType } : {}),
          signupSource: isInvitedUser ? SignupSource.TeamInvite : SignupSource.SelfServe,
          signupMethod: isInvitedUser ? "invite" : authMethod
        }
      });

      if (organizationId) {
        void server.services.telemetry.sendPostHogEvents({
          event: PostHogEventTypes.OrganizationCreated,
          distinctId: user.username ?? "",
          organizationId,
          properties: {
            name: "organizationName" in req.body ? (req.body.organizationName as string) : ""
          }
        });
      }

      const signupDistinctId = user.username ?? user.email ?? "";
      if (signupDistinctId) {
        void server.services.telemetry.identifyUser(
          signupDistinctId,
          {
            email: user.email ?? undefined,
            username: user.username,
            userId: user.id,
            firstName: user.firstName ?? undefined,
            lastName: user.lastName ?? undefined,
            isEmailVerified: user.isEmailVerified ?? undefined,
            isMfaEnabled: user.isMfaEnabled ?? undefined,
            superAdmin: user.superAdmin ?? undefined
          },
          { skipDedup: true }
        );
      }

      void res.setCookie("jid", refreshToken, {
        httpOnly: true,
        path: "/api",
        sameSite: "strict",
        secure: appCfg.HTTPS_ENABLED
      });

      addAuthOriginDomainCookie(res);

      return { message: "Successfully set up account", user, token: accessToken };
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
      body: z.object({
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
          .enum([
            "secret-manager",
            "cert-manager",
            "kms",
            "secret-scanning",
            "pam",
            "agent-vault",
            "organization-overview"
          ])
          .optional(),
        attributionSource: z.string().trim().max(512).optional()
      }),
      response: {
        200: z.object({
          message: z.string()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      const distinctId = getTelemetryDistinctId(req);
      const organizationId = req.actor.orgId;

      // Persisted for SQL analytics alongside the PostHog events; a DB failure must not
      // take the telemetry down with it.
      if (organizationId) {
        try {
          await server.services.signup.recordOnboardingResponse({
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

      if (req.body.selectedProduct) {
        void server.services.telemetry.sendPostHogEvents({
          event: PostHogEventTypes.SignupProductSelected,
          distinctId,
          ...(organizationId ? { organizationId } : {}),
          properties: {
            product: req.body.selectedProduct
          }
        });
      }

      if (req.body.selectedProducts) {
        const { selectedProducts } = req.body;
        const isExploring = selectedProducts.length === 0;
        void server.services.telemetry.sendPostHogEvents({
          event: PostHogEventTypes.SignupProductsSubmitted,
          distinctId,
          ...(organizationId ? { organizationId } : {}),
          properties: {
            products: selectedProducts,
            productCount: selectedProducts.length,
            isExploring,
            $set_once: {
              signupProducts: selectedProducts,
              signupProductCount: selectedProducts.length,
              signupIsExploring: isExploring
            }
          }
        });
      }

      if (req.body.launchDestination) {
        void server.services.telemetry.sendPostHogEvents({
          event: PostHogEventTypes.SignupLaunchDestinationSelected,
          distinctId,
          ...(organizationId ? { organizationId } : {}),
          properties: {
            launchDestination: req.body.launchDestination
          }
        });
      }

      if (req.body.attributionSource) {
        void server.services.telemetry.sendPostHogEvents({
          event: PostHogEventTypes.SignupAttributionProvided,
          distinctId,
          ...(organizationId ? { organizationId } : {}),
          properties: {
            attributionSource: req.body.attributionSource,
            attributionType: SignupAttributionType.UserProvided
          }
        });

        // The email comes from the signed-in user, never the request, so a caller can only update their own contact.
        if (req.auth.authMode === AuthMode.JWT && req.auth.user.email) {
          void server.services.telemetry.sendHubSpotSignupAttribution({
            userId: req.auth.user.id,
            email: req.auth.user.email,
            userCreatedAt: req.auth.user.createdAt,
            attributionSource: req.body.attributionSource,
            attributionType: SignupAttributionType.UserProvided,
            ipAddress: req.realIp
          });
        }
      }

      return { message: "Onboarding response recorded" };
    }
  });
};
