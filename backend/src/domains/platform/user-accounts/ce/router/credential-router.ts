import { z } from "zod";

import { ActorType, AuthMode } from "@app/lib/auth/actor-types";
import { normalizeEmail } from "@app/lib/validator";
import { PasswordPolicySchema } from "@app/lib/validator/password-policy";
import { authRateLimit, smtpRateLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";
import { SanitizedUserSchema } from "@app/server/routes/sanitizedSchemas";
import { UserEncryption } from "@app/services/user/user-types";

import { TCredentialService } from "../services/credentials/service";

export type TCredentialRouterDeps = {
  credentialService: TCredentialService;
  // HTTPS_ENABLED: the cookies a password change clears or sets are sent over HTTPS only.
  secureCookies: boolean;
};

const recoveryRateLimit = () =>
  smtpRateLimit({
    keyGenerator: (req) => {
      const email = (req.body as { email?: string })?.email;
      return email ? normalizeEmail(email).substring(0, 100) : req.realIp;
    }
  });

// /api/v1/password
export const registerPasswordRouter = async (
  server: FastifyZodProvider,
  { credentialService, secureCookies }: TCredentialRouterDeps
) => {
  server.route({
    method: "POST",
    url: "/email/password-setup",
    config: {
      rateLimit: smtpRateLimit({
        keyGenerator: (req) => (req.auth.actorType === ActorType.USER ? req.auth.userId : req.realIp)
      })
    },
    schema: {
      operationId: "sendPasswordSetupEmail",
      response: {
        200: z.object({
          message: z.string()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      await credentialService.sendPasswordSetupEmail(req.actor.id);

      return {
        message: "A password setup link has been sent"
      };
    }
  });

  server.route({
    method: "POST",
    url: "/password-setup",
    config: {
      rateLimit: authRateLimit
    },
    schema: {
      operationId: "setupPassword",
      body: z.object({
        password: PasswordPolicySchema,
        token: z.string().trim()
      }),
      response: {
        200: z.object({
          message: z.string()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req, res) => {
      await credentialService.setupPassword({
        userId: req.actor.id,
        password: req.body.password,
        token: req.body.token
      });

      void res.cookie("jid", "", {
        httpOnly: true,
        path: "/api",
        sameSite: "strict",
        secure: secureCookies
      });

      return { message: "Successfully setup password" };
    }
  });
};

// /api/v2/password
export const registerPasswordV2Router = async (
  server: FastifyZodProvider,
  { credentialService, secureCookies }: TCredentialRouterDeps
) => {
  server.route({
    method: "POST",
    url: "/password-reset",
    config: {
      rateLimit: authRateLimit
    },
    schema: {
      operationId: "resetPassword",
      body: z.object({
        newPassword: PasswordPolicySchema
      })
    },
    handler: async (req) => {
      await credentialService.resetPasswordWithRecoveryToken({
        authorization: req.headers.authorization,
        newPassword: req.body.newPassword
      });
    }
  });

  server.route({
    method: "POST",
    url: "/user/password-reset",
    schema: {
      operationId: "resetUserPassword",
      body: z.object({
        oldPassword: z.string().trim(),
        newPassword: PasswordPolicySchema
      })
    },
    config: {
      rateLimit: authRateLimit
    },
    onRequest: verifyAuth([AuthMode.JWT], { requireOrg: false }),
    handler: async (req, res) => {
      await credentialService.changePassword({
        userId: req.actor.id,
        currentPassword: req.body.oldPassword,
        newPassword: req.body.newPassword
      });

      void res.cookie("jid", "", {
        httpOnly: true,
        path: "/api",
        sameSite: "strict",
        secure: secureCookies
      });

      void res.cookie("infisical-project-assume-privileges", "", {
        httpOnly: true,
        path: "/api",
        sameSite: "strict",
        secure: secureCookies,
        maxAge: 0
      });

      void res.cookie("aod", "", {
        httpOnly: false,
        path: "/api",
        sameSite: "lax",
        secure: secureCookies,
        maxAge: 0
      });
    }
  });
};

// /api/v1/account-recovery
export const registerAccountRecoveryRouter = async (
  server: FastifyZodProvider,
  { credentialService }: Pick<TCredentialRouterDeps, "credentialService">
) => {
  server.route({
    method: "POST",
    url: "/send-email",
    config: {
      rateLimit: recoveryRateLimit()
    },
    schema: {
      operationId: "sendAccountRecoveryEmail",
      body: z.object({
        email: z.string().trim().email().max(255),
        captchaToken: z.string().trim().max(5000).optional()
      }),
      response: {
        200: z.object({
          message: z.string()
        })
      }
    },
    handler: async (req) => {
      await credentialService.sendRecoveryEmail({
        email: req.body.email,
        ip: req.realIp,
        captchaToken: req.body.captchaToken
      });

      return {
        message: "If an account exists with this email, a recovery link has been sent"
      };
    }
  });

  server.route({
    method: "POST",
    url: "/verify-email",
    config: {
      rateLimit: recoveryRateLimit()
    },
    schema: {
      operationId: "verifyAccountRecoveryEmail",
      body: z.object({
        email: z.string().trim().email().max(255),
        code: z.string().trim().min(1).max(100)
      }),
      response: {
        200: z.object({
          user: SanitizedUserSchema,
          token: z.string(),
          userEncryptionVersion: z.nativeEnum(UserEncryption)
        })
      }
    },
    handler: async (req) => {
      return credentialService.verifyRecoveryEmail({ email: req.body.email, code: req.body.code });
    }
  });

  server.route({
    method: "POST",
    url: "/enable-email-auth",
    config: {
      rateLimit: authRateLimit
    },
    schema: {
      headers: z.object({
        authorization: z.string()
      }),
      response: {
        200: z.object({
          message: z.string()
        })
      },
      operationId: "enableEmailAuthForUser"
    },
    handler: async (req) => {
      await credentialService.enableEmailAuth(req.headers.authorization);
      return { message: "Email authentication enabled successfully" };
    }
  });
};
