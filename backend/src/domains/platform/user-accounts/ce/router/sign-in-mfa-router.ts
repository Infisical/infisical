import { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";

import { AuthenticationRefusedError, EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { USERS } from "@app/lib/api-docs";
import { MfaMethod } from "@app/lib/auth/actor-types";
import { mfaRateLimit } from "@app/server/config/rateLimiter";
import { addAuthOriginDomainCookie, setRefreshTokenCookie } from "@app/server/lib/cookie";

import { MfaPolicy } from "../models/mfa-policy";
import { TMfaFactorService } from "../services/mfa-factors/service";
import { TPasskeyService } from "../services/passkeys/service";
import { TSignInMfaService } from "../services/sign-in-mfa/service";

export type TSignInMfaRouterDeps = {
  signInMfaService: TSignInMfaService;
  mfaFactorService: TMfaFactorService;
  passkeyService: TPasskeyService;
  // HTTPS_ENABLED: the session cookie is sent over HTTPS only.
  secureCookies: boolean;
};

const verificationResponse = z.object({
  encryptionVersion: z.number().default(1).nullable().optional(),
  protectedKey: z.string().nullish(),
  protectedKeyIV: z.string().nullish(),
  protectedKeyTag: z.string().nullish(),
  publicKey: z.string().nullish(),
  encryptedPrivateKey: z.string().nullish(),
  iv: z.string().nullish(),
  tag: z.string().nullish(),
  token: z.string()
});

// /api/v2/auth/mfa: the MFA step of a sign-in, authenticated by the MFA token the sign-in handed out.
export const registerSignInMfaRouter = async (
  server: FastifyZodProvider,
  { signInMfaService, mfaFactorService, passkeyService, secureCookies }: TSignInMfaRouterDeps
) => {
  const completeSignIn = async (
    req: FastifyRequest,
    res: FastifyReply,
    { mfaToken, mfaMethod, isRecoveryCode }: { mfaToken: string; mfaMethod: MfaMethod; isRecoveryCode?: boolean }
  ) => {
    const userAgent = req.headers["user-agent"];
    const mfaJwtToken = req.headers.authorization?.replace("Bearer ", "");
    if (!userAgent) throw new RuleViolationError({ message: "User agent header is required" });
    if (!mfaJwtToken) throw new AuthenticationRefusedError({ message: "Authorization header is required" });

    const { user, token } = await signInMfaService.verifyMfaToken({
      userAgent,
      mfaJwtToken,
      ip: req.realIp,
      userId: req.mfa.userId,
      orgId: req.mfa.orgId,
      mfaToken,
      mfaMethod,
      allowedMfaMethods: req.mfa.allowedMfaMethods,
      isRecoveryCode
    });

    setRefreshTokenCookie(res, token.refresh, secureCookies);

    addAuthOriginDomainCookie(res);

    return { ...user, hashedPassword: null, token: token.access };
  };

  server.decorateRequest("mfa");
  server.addHook("preValidation", async (req, res) => {
    const authorizationHeader = req.headers.authorization;

    if (!authorizationHeader || !authorizationHeader.startsWith("Bearer ")) {
      void res.status(401).send({ error: "Missing bearer token" });
      return res;
    }
    const token = authorizationHeader.split(" ")[1];
    if (!token) {
      void res.status(401).send({ error: "Missing bearer token" });
      return res;
    }

    req.mfa = await signInMfaService.authenticateMfaToken(token);
  });

  server.route({
    method: "POST",
    url: "/mfa/send",
    config: {
      rateLimit: mfaRateLimit
    },
    schema: {
      operationId: "resendMfaToken",
      response: {
        200: z.object({
          message: z.string()
        })
      }
    },
    handler: async (req) => {
      await signInMfaService.resendMfaToken(req.mfa.userId, req.mfa.allowedMfaMethods);
      return { message: "Successfully send new mfa code" };
    }
  });

  server.route({
    method: "GET",
    url: "/mfa/check/totp",
    config: {
      rateLimit: mfaRateLimit
    },
    schema: {
      operationId: "checkTotpMfa",
      response: {
        200: z.object({
          isVerified: z.boolean()
        })
      }
    },
    handler: async (req) => {
      try {
        const totpConfig = await mfaFactorService.getTotpConfig(req.mfa.userId);

        return {
          isVerified: Boolean(totpConfig)
        };
      } catch (error) {
        if (error instanceof EntityNotFoundError || error instanceof RuleViolationError) {
          return { isVerified: false };
        }

        throw error;
      }
    }
  });

  server.route({
    url: "/mfa/verify",
    method: "POST",
    config: {
      rateLimit: mfaRateLimit
    },
    schema: {
      operationId: "verifyMfa",
      body: z.object({
        mfaToken: z.string().trim(),
        mfaMethod: z.nativeEnum(MfaMethod).optional().default(MfaMethod.EMAIL)
      }),
      response: {
        200: verificationResponse
      }
    },
    handler: async (req, res) =>
      completeSignIn(req, res, { mfaToken: req.body.mfaToken, mfaMethod: req.body.mfaMethod })
  });

  server.route({
    url: "/mfa/verify/recovery-code",
    method: "POST",
    config: {
      rateLimit: mfaRateLimit
    },
    schema: {
      operationId: "verifyMfaRecoveryCode",
      body: z.object({
        recoveryCode: z.string().trim().length(8, "Recovery code must be 8 characters")
      }),
      response: {
        200: verificationResponse
      }
    },
    // A recovery code stands in for any factor. The session records an allowed method so switching orgs doesn't treat
    // it as a changed method and ask for MFA again.
    handler: async (req, res) =>
      completeSignIn(req, res, {
        mfaToken: req.body.recoveryCode,
        mfaMethod: req.mfa.allowedMfaMethods[0],
        isRecoveryCode: true
      })
  });

  server.route({
    method: "GET",
    url: "/mfa/check/webauthn",
    config: {
      rateLimit: mfaRateLimit
    },
    schema: {
      operationId: "checkWebauthnMfa",
      response: {
        200: z.object({
          hasPasskeys: z.boolean()
        })
      }
    },
    handler: async (req) => {
      const { credentials } = await passkeyService.list(req.mfa.userId);
      return { hasPasskeys: credentials.length > 0 };
    }
  });

  // What the sign-in MFA step offers: the method to show first, the other set-up methods the org allows ("More
  // options"), when nothing usable is set up, the allowed methods the user can enroll, and whether a recovery code
  // can stand in for them.
  server.route({
    method: "GET",
    url: "/mfa/methods",
    config: {
      rateLimit: mfaRateLimit
    },
    schema: {
      operationId: "getMfaMethods",
      response: {
        200: z.object({
          challengeMethod: z.nativeEnum(MfaMethod),
          usableMethods: z.nativeEnum(MfaMethod).array(),
          enrollableMethods: z.nativeEnum(MfaMethod).array(),
          hasRecoveryCodes: z.boolean().describe(USERS.GET_MFA_METHODS.hasRecoveryCodes)
        })
      }
    },
    handler: async (req) => {
      const [enrolledMethods, hasRecoveryCodes] = await Promise.all([
        mfaFactorService.getEnrolledMethods(req.mfa.user),
        mfaFactorService.hasRecoveryCodes(req.mfa.userId)
      ]);
      const { usableMethods, challengeMethod } = MfaPolicy.resolveChallenge({
        allowedMethods: req.mfa.allowedMfaMethods,
        enrolledMethods,
        preferredMethod: req.mfa.user.selectedMfaMethod
      });
      const enrollableMethods = usableMethods.length
        ? []
        : req.mfa.allowedMfaMethods.filter((method) => method !== MfaMethod.EMAIL);

      return {
        challengeMethod: challengeMethod ?? enrollableMethods[0] ?? MfaMethod.EMAIL,
        usableMethods,
        enrollableMethods,
        hasRecoveryCodes
      };
    }
  });
};
