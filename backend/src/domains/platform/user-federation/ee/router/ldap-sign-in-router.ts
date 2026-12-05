/* eslint-disable @typescript-eslint/no-explicit-any */
/* eslint-disable @typescript-eslint/no-unsafe-return */
/* eslint-disable @typescript-eslint/no-unsafe-member-access */
/* eslint-disable @typescript-eslint/no-unsafe-assignment */
/* eslint-disable @typescript-eslint/no-unsafe-call */
/* eslint-disable @typescript-eslint/no-unsafe-argument */
import { Authenticator } from "@fastify/passport";
import { requestContext } from "@fastify/request-context";
import fastifySession from "@fastify/session";
import { FastifyRequest } from "fastify";
import LdapStrategy from "passport-ldapauth";
import { z } from "zod";

import { RuleViolationError } from "@app/domains/lib/errors";
import { recordSignInAudits, ExternalIdentity, signInAuditsOf } from "@app/domains/platform/user-accounts/ce/module";
import { getConfig } from "@app/lib/config/env";
import { logger } from "@app/lib/logger";
import {
  AuthAttemptAuthMethod,
  AuthAttemptAuthResult,
  authAttemptCounter,
  recordAuthAttemptMetric
} from "@app/lib/telemetry/metrics";
import { writeLimit } from "@app/server/config/rateLimiter";
import { ProviderAuthResult } from "@app/services/auth/auth-type";

import { TLdapLoginConfig, TLdapSignInInput } from "../services/ldap-sign-in/service";
import { TLdapSignInRouterDeps } from "./types";

// Mounted at /api/v1/sso/ldap, and at /api/v1/ldap as a legacy path: LDAP sign-in.
export const registerLdapSignInRouter = async (server: FastifyZodProvider, deps: TLdapSignInRouterDeps) => {
  const { ldapSignInService, signUpTelemetry, isLegacyPath = false } = deps;
  const appCfg = getConfig();

  const ldapLogin = async (dto: TLdapSignInInput) => {
    const authMetricStartTime = performance.now();
    try {
      const { newUser, ...callbackResult } = await ldapSignInService.signIn(dto);
      if (newUser) {
        signUpTelemetry.recordSignUp({
          distinctId: newUser.username,
          orgId: dto.orgId,
          username: newUser.username,
          email: newUser.email,
          signupMethod: "ldap"
        });
      }

      if (appCfg.OTEL_TELEMETRY_COLLECTION_ENABLED) {
        authAttemptCounter.add(1, {
          "infisical.user.email": dto.email,
          "infisical.organization.id": dto.orgId,
          "infisical.auth.method": AuthAttemptAuthMethod.LDAP,
          "infisical.auth.result": AuthAttemptAuthResult.SUCCESS,
          "client.address": dto.ip,
          "user_agent.original": dto.userAgent
        });
      }

      recordAuthAttemptMetric({
        startTime: authMetricStartTime,
        method: AuthAttemptAuthMethod.LDAP,
        result: AuthAttemptAuthResult.SUCCESS,
        orgId: dto.orgId
      });

      return callbackResult;
    } catch (error) {
      if (appCfg.OTEL_TELEMETRY_COLLECTION_ENABLED) {
        authAttemptCounter.add(1, {
          "infisical.user.email": dto.email,
          "infisical.organization.id": dto.orgId,
          "infisical.auth.method": AuthAttemptAuthMethod.LDAP,
          "infisical.auth.result": AuthAttemptAuthResult.FAILURE,
          "client.address": dto.ip,
          "user_agent.original": dto.userAgent
        });
      }

      recordAuthAttemptMetric({
        startTime: authMetricStartTime,
        method: AuthAttemptAuthMethod.LDAP,
        result: AuthAttemptAuthResult.FAILURE,
        orgId: dto.orgId,
        error
      });

      throw error;
    }
  };
  const passport = new Authenticator({ key: "ldap", userProperty: "passportUser" });
  await server.register(fastifySession, { secret: server.cookieSigningKey });
  await server.register(passport.initialize());
  await server.register(passport.secureSession());

  // Passport resolves the config in getLdapPassportOpts and needs it again in the verify callback of the same request.
  const ldapConfigOfRequest = new WeakMap<object, TLdapLoginConfig>();

  const getLdapPassportOpts = (req: FastifyRequest, done: any) => {
    const { organizationSlug } = req.body as {
      organizationSlug: string;
    };

    process.nextTick(async () => {
      try {
        const { opts, ldapConfig } = await ldapSignInService.bootLogin(organizationSlug);
        ldapConfigOfRequest.set(req, ldapConfig);
        done(null, opts);
      } catch (err) {
        done(err);
      }
    });
  };

  passport.use(
    new LdapStrategy(
      getLdapPassportOpts as any,
      // eslint-disable-next-line
      async (req, user, cb) => {
        try {
          if (!user.mail) throw new RuleViolationError({ message: "Invalid request. Missing mail attribute on user." });
          const fastifyReq = req as unknown as FastifyRequest;
          const ldapConfig = ldapConfigOfRequest.get(req);
          if (!ldapConfig) throw new RuleViolationError({ message: "Failed to authenticate with LDAP" });

          let groups: { dn: string; cn: string }[] | undefined;
          if (ldapConfig.groupSearchBase) {
            groups = await ldapSignInService.findUserGroups(ldapConfig, { uid: user.uid, dn: user.dn });
          }

          const externalId = ldapConfig.uniqueUserAttribute ? user[ldapConfig.uniqueUserAttribute] : user.uidNumber;
          const username = ldapConfig.uniqueUserAttribute ? externalId : user.uid;

          const callbackPort =
            typeof fastifyReq?.body === "object"
              ? (fastifyReq.body as { callbackPort?: number })?.callbackPort
              : undefined;

          const assertedName = ExternalIdentity.resolveAssertedProfileName({
            givenName: user.givenName,
            familyName: user.sn,
            displayName: user.cn
          });

          const loginResult = await ldapLogin({
            externalId,
            username,
            ldapConfigId: ldapConfig.id,
            firstName: assertedName?.firstName ?? "",
            lastName: assertedName?.lastName ?? "",
            email: user.mail,
            groups,
            ip: requestContext.get("ip") || "",
            userAgent: requestContext.get("userAgent") || "",
            callbackPort: callbackPort || undefined,
            orgId: ldapConfig.organization
          });

          return cb(null, loginResult);
        } catch (error) {
          logger.error(error);
          await recordSignInAudits(deps, signInAuditsOf(error));
          return cb(error, false);
        }
      }
    )
  );

  server.route({
    url: "/login",
    method: "POST",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      ...(isLegacyPath ? {} : { operationId: "loginWithLdapSso" }),
      body: z.object({
        organizationSlug: z.string().trim(),
        callbackPort: z.coerce.number().optional()
      })
    },
    preValidation: passport.authenticate("ldapauth", {
      session: false
      // failureFlash: true,
      // failureRedirect: "/login/provider/error"
      // this is due to zod type difference
    }) as any,
    handler: async (req, res) => {
      const passportResult = req.passportUser;
      const cbPort = passportResult.callbackPort;
      await recordSignInAudits(deps, passportResult.audits);
      let nextUrl;

      if (passportResult.result === ProviderAuthResult.SESSION) {
        void res.setCookie("jid", passportResult.tokens.refresh, {
          httpOnly: true,
          path: "/api",
          sameSite: "strict",
          secure: appCfg.HTTPS_ENABLED
        });
        const sessionUrl = new URL("/login/select-organization", appCfg.SITE_URL);
        if (cbPort) sessionUrl.searchParams.set("callback_port", String(cbPort));
        nextUrl = sessionUrl.toString();
      } else if (passportResult.result === ProviderAuthResult.SIGNUP_REQUIRED) {
        const signupUrl = new URL("/signup/sso", appCfg.SITE_URL);
        signupUrl.searchParams.set("token", passportResult.signupToken);
        if (cbPort) signupUrl.searchParams.set("callback_port", String(cbPort));
        nextUrl = signupUrl.toString();
      } else {
        throw new RuleViolationError({ message: "Unexpected auth result" });
      }

      return res.status(200).send({ nextUrl });
    }
  });
};
