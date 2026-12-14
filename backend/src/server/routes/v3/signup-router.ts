import { z } from "zod";

import { SIGNUP } from "@app/lib/api-docs";
import { getConfig } from "@app/lib/config/env";
import { BadRequestError } from "@app/lib/errors";
import { PasswordPolicySchema } from "@app/lib/validator/password-policy";
import { authRateLimit } from "@app/server/config/rateLimiter";
import { addAuthOriginDomainCookie, setRefreshTokenCookie } from "@app/server/lib/cookie";
import { GenericResourceNameSchema } from "@app/server/lib/schemas";
import { CompleteAccountType } from "@app/services/auth/auth-signup-type";
import {
  AttributionUrlSchema,
  CONSENT_COOKIE_NAME,
  parseMarketingConsent,
  SignupFirstTouchSchema
} from "@app/services/telemetry/signup-attribution";
import { PostHogEventTypes, SignupAttributionType, SignupSource } from "@app/services/telemetry/telemetry-types";

import { SanitizedUserSchema } from "../sanitizedSchemas";

export const registerSignupRouter = async (server: FastifyZodProvider) => {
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
          ipAddress: req.realIp,
          marketingConsent: parseMarketingConsent(req.cookies?.[CONSENT_COOKIE_NAME])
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

      setRefreshTokenCookie(res, refreshToken, appCfg.HTTPS_ENABLED);

      addAuthOriginDomainCookie(res);

      return { message: "Successfully set up account", user, token: accessToken };
    }
  });
};
