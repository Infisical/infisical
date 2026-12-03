import { FastifyRequest } from "fastify";
import { z } from "zod";

import { TUsers } from "@app/db/schemas";
import { AuthenticationRefusedError, RuleViolationError } from "@app/domains/lib/errors";
import { AuthMode } from "@app/lib/auth/actor-types";
import { INFISICAL_PROVIDER_GITHUB_ACCESS_TOKEN } from "@app/lib/config/const";
import { authRateLimit } from "@app/server/config/rateLimiter";
import { addAuthOriginDomainCookie } from "@app/server/lib/cookie";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AuditedSignInRefusal, TSignInService } from "../services/sign-in/service";
import { recordSignInAudits, TSignInAuditDeps } from "./helpers/sign-in-audits";

// Product analytics for a password sign-in. Fire and forget.
export type TSignInTelemetry = {
  identifyUser(user: TUsers): void;
  recordPasswordLogin(user: TUsers, input: { email: string; userAgent: string }): void;
};

// The GitHub org sync a GitHub sign-in hands over in a cookie, run once the user picks an org. An EE service the mount
// site reaches.
export type TGithubOrgSyncHook = {
  syncUserGroups(
    req: FastifyRequest,
    input: { orgId: string; userId: string; username: string; accessToken: string }
  ): Promise<void>;
};

export type TSignInRouterDeps = TSignInAuditDeps & {
  signInService: TSignInService;
  signInTelemetry: TSignInTelemetry;
  githubOrgSync: TGithubOrgSyncHook;
  // HTTPS_ENABLED: the session cookies are sent over HTTPS only.
  secureCookies: boolean;
};

// /api/v3/auth: password sign-in and picking the org a session is for.
export const registerSignInRouter = async (server: FastifyZodProvider, deps: TSignInRouterDeps) => {
  const { signInService, signInTelemetry, githubOrgSync, secureCookies } = deps;

  const clearAssumedPrivileges = (res: Parameters<typeof addAuthOriginDomainCookie>[0]) => {
    void res.cookie("infisical-project-assume-privileges", "", {
      httpOnly: true,
      path: "/api",
      sameSite: "strict",
      secure: secureCookies,
      maxAge: 0
    });
  };

  server.route({
    method: "POST",
    url: "/login1",
    config: {
      rateLimit: authRateLimit
    },
    schema: {
      operationId: "loginGenServerPublicKeyV3",
      body: z.object({
        email: z.string().trim(),
        providerAuthToken: z.string().trim().optional(),
        clientPublicKey: z.string().trim()
      }),
      response: {
        200: z.object({
          serverPublicKey: z.string().nullish(),
          salt: z.string().nullish()
        })
      }
    },
    handler: async (req) => {
      const { serverPublicKey, salt } = await signInService.loginGenServerPublicKey({
        email: req.body.email,
        clientPublicKey: req.body.clientPublicKey,
        providerAuthToken: req.body.providerAuthToken
      });

      return { serverPublicKey, salt };
    }
  });

  server.route({
    method: "POST",
    url: "/select-organization",
    config: {
      rateLimit: authRateLimit,
      skipCurrentOrgSsoCheck: true,
      skipOrgBlocklistCheck: true
    },
    schema: {
      operationId: "selectOrganizationV3",
      body: z.object({
        organizationId: z.string().trim(),
        userAgent: z.enum(["cli"]).optional()
      }),
      response: {
        200: z.object({
          token: z.string(),
          isMfaEnabled: z.boolean(),
          mfaMethod: z.string().optional()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT], { requireOrg: false }),
    handler: async (req, res) => {
      if (req.auth.authMode !== AuthMode.JWT) {
        throw new AuthenticationRefusedError({ message: "Invalid auth mode" });
      }

      let selection;
      try {
        selection = await signInService.selectOrganization({
          userAgent: req.body.userAgent ?? req.headers["user-agent"],
          organizationId: req.body.organizationId,
          ipAddress: req.realIp,
          userId: req.auth.userId,
          userAuthMethod: req.auth.authMethod,
          actorRootOrgId: req.auth.rootOrgId,
          issuingRootOrgId: req.auth.token.issuingRootOrgId,
          isMfaVerified: req.auth.isMfaVerified,
          mfaMethod: req.auth.mfaMethod,
          idpMfaOrgId: req.auth.idpMfaOrgId
        });
      } catch (error) {
        if (error instanceof AuditedSignInRefusal) await recordSignInAudits(deps, error.audits);
        throw error;
      }
      await recordSignInAudits(deps, selection.audits);

      if (selection.isMfaEnabled) {
        return {
          token: selection.mfa,
          isMfaEnabled: true,
          mfaMethod: selection.mfaMethod
        };
      }

      const githubOauthAccessToken = req.cookies[INFISICAL_PROVIDER_GITHUB_ACCESS_TOKEN];
      if (githubOauthAccessToken) {
        await githubOrgSync
          .syncUserGroups(req, {
            orgId: req.body.organizationId,
            userId: selection.user.id,
            username: selection.user.username,
            accessToken: githubOauthAccessToken
          })
          .finally(() => {
            void res.setCookie(INFISICAL_PROVIDER_GITHUB_ACCESS_TOKEN, "", {
              httpOnly: true,
              path: "/api",
              sameSite: "strict",
              secure: secureCookies,
              maxAge: 0
            });
          });
      }

      void res.setCookie("jid", selection.refresh, {
        httpOnly: true,
        path: "/api",
        sameSite: "strict",
        secure: secureCookies
      });

      addAuthOriginDomainCookie(res);
      clearAssumedPrivileges(res);

      return { token: selection.access, isMfaEnabled: false };
    }
  });

  server.route({
    method: "POST",
    url: "/login2",
    config: {
      rateLimit: authRateLimit
    },
    schema: {
      operationId: "loginExchangeClientProofV3",
      body: z.object({
        email: z.string().toLowerCase().trim(),
        providerAuthToken: z.string().trim().optional(),
        clientProof: z.string().trim(),
        captchaToken: z.string().trim().optional(),
        password: z.string().trim()
      }),
      response: {
        200: z.object({
          encryptionVersion: z.number().default(1).nullish(),
          protectedKey: z.string().nullish(),
          protectedKeyIV: z.string().nullish(),
          protectedKeyTag: z.string().nullish(),
          publicKey: z.string().nullish(),
          encryptedPrivateKey: z.string().nullish(),
          iv: z.string().nullish(),
          tag: z.string().nullish(),
          token: z.string()
        })
      }
    },
    handler: async (req, res) => {
      const userAgent = req.headers["user-agent"];
      if (!userAgent) throw new RuleViolationError({ message: "User agent header is required" });

      const { tokens, user } = await signInService.login({
        email: req.body.email,
        password: req.body.password,
        ip: req.realIp,
        userAgent,
        captchaToken: req.body.captchaToken
      });

      signInTelemetry.identifyUser(user);
      signInTelemetry.recordPasswordLogin(user, { email: req.body.email, userAgent });

      void res.setCookie("jid", tokens.refreshToken, {
        httpOnly: true,
        path: "/api",
        sameSite: "strict",
        secure: secureCookies
      });

      addAuthOriginDomainCookie(res);
      clearAssumedPrivileges(res);

      return { token: tokens.accessToken, encryptionVersion: 2 };
    }
  });

  // Password sign-in without SRP.
  server.route({
    method: "POST",
    url: "/login",
    config: {
      rateLimit: authRateLimit
    },
    schema: {
      operationId: "loginV3",
      body: z.object({
        email: z.string().trim(),
        password: z.string().trim(),
        captchaToken: z.string().trim().optional()
      }),
      response: {
        200: z.object({
          accessToken: z.string()
        })
      }
    },
    handler: async (req, res) => {
      const userAgent = req.headers["user-agent"];
      if (!userAgent) throw new RuleViolationError({ message: "User agent header is required" });

      const { tokens, user } = await signInService.login({
        email: req.body.email,
        password: req.body.password,
        ip: req.realIp,
        userAgent,
        captchaToken: req.body.captchaToken
      });

      signInTelemetry.identifyUser(user);

      void res.setCookie("jid", tokens.refreshToken, {
        httpOnly: true,
        path: "/api",
        sameSite: "strict",
        secure: secureCookies
      });

      addAuthOriginDomainCookie(res);
      clearAssumedPrivileges(res);

      return { accessToken: tokens.accessToken };
    }
  });
};
