/* eslint-disable @typescript-eslint/no-explicit-any */
/* eslint-disable @typescript-eslint/no-unsafe-return */
/* eslint-disable @typescript-eslint/no-unsafe-member-access */
/* eslint-disable @typescript-eslint/no-unsafe-assignment */
/* eslint-disable @typescript-eslint/no-unsafe-call */
/* eslint-disable @typescript-eslint/no-unsafe-argument */
import { Authenticator, Strategy } from "@fastify/passport";
import { requestContext } from "@fastify/request-context";
import fastifySession from "@fastify/session";
import RedisStore from "connect-redis";
import { Strategy as OpenIdStrategy, TokenSet } from "openid-client";
import { z } from "zod";

import { PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { recordSignInAudits, ExternalIdentity, signInAuditsOf } from "@app/domains/platform/user-accounts/ce/module";
import { AuthMode } from "@app/lib/auth/actor-types";
import { getConfig } from "@app/lib/config/env";
import {
  AuthAttemptAuthMethod,
  AuthAttemptAuthResult,
  authAttemptCounter,
  recordAuthAttemptMetric
} from "@app/lib/telemetry/metrics";
import { matchesAllowedEmailDomain } from "@app/lib/validator";
import { authRateLimit } from "@app/server/config/rateLimiter";
import { addAuthOriginDomainCookie } from "@app/server/lib/cookie";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";
import { ProviderAuthResult } from "@app/services/auth/auth-type";
import { matchIdpMfaSignal } from "@app/services/auth/idp-mfa-signal";

import { TOidcSignInRouterDeps } from "./types";

// Mounted at /api/v1/sso/oidc: the OIDC login redirect, its callback, and whether the org's config manages groups.
export const registerOidcSignInRouter = async (server: FastifyZodProvider, deps: TOidcSignInRouterDeps) => {
  const { oidcSignInService, signUpTelemetry } = deps;
  const appCfg = getConfig();

  // Builds the passport strategy for the org a login names. Its verify callback signs the user in and answers passport
  // itself, so a failed sign-in records the audits it carries here.
  const getOrgAuthStrategy = async (
    identifier: string,
    identifierType: "domain" | "orgSlug" = "domain",
    callbackPort?: string
  ) => {
    const { client, supportsPKCE, org, settings } = await oidcSignInService.buildLoginClient({
      identifier,
      identifierType
    });

    return new OpenIdStrategy(
      {
        client,
        passReqToCallback: true,
        usePKCE: supportsPKCE,
        params: { prompt: "login", ...(supportsPKCE ? { code_challenge_method: "S256" } : {}) }
      },
      (_req: any, tokenSet: TokenSet, cb: any) => {
        const authMetricStartTime = performance.now();
        const claims = tokenSet.claims();
        if (!claims.email) {
          throw new RuleViolationError({
            message: "Invalid request. Missing email claim."
          });
        }

        if (!matchesAllowedEmailDomain(claims.email, settings.allowedEmailDomains ?? "")) {
          throw new PermissionDeniedError({
            message: "Email not allowed."
          });
        }

        const assertedName = ExternalIdentity.resolveAssertedProfileName({
          givenName: claims?.given_name,
          familyName: claims?.family_name,
          displayName: claims?.name
        });
        if (!assertedName) {
          throw new RuleViolationError({
            message: "Invalid request. Missing name claim."
          });
        }

        const groups = typeof claims.groups === "string" ? [claims.groups] : (claims.groups as string[] | undefined);

        oidcSignInService
          .signIn({
            email: claims.email.toLowerCase(),
            externalId: claims.sub,
            firstName: assertedName.firstName,
            lastName: assertedName.lastName,
            orgId: org.id,
            ip: requestContext.get("ip") || "",
            userAgent: requestContext.get("userAgent") || "",
            groups,
            callbackPort,
            manageGroupMemberships: settings.manageGroupMemberships,
            idpMfa: matchIdpMfaSignal({ kind: "oidc", claims, config: settings })
          })
          .then(({ newUser, ...loginResult }) => {
            if (newUser) {
              signUpTelemetry.recordSignUp({
                distinctId: newUser.username,
                orgId: org.id,
                username: newUser.username,
                email: newUser.email,
                signupMethod: "oidc"
              });
            }
            cb(null, loginResult);

            if (appCfg.OTEL_TELEMETRY_COLLECTION_ENABLED) {
              authAttemptCounter.add(1, {
                "infisical.user.email": claims?.email?.toLowerCase(),
                "infisical.user.id": loginResult.userId,
                "infisical.organization.id": org.id,
                "infisical.organization.name": org.name,
                "infisical.auth.method": AuthAttemptAuthMethod.OIDC,
                "infisical.auth.result": AuthAttemptAuthResult.SUCCESS,
                "client.address": requestContext.get("ip"),
                "user_agent.original": requestContext.get("userAgent")
              });
            }

            recordAuthAttemptMetric({
              startTime: authMetricStartTime,
              method: AuthAttemptAuthMethod.OIDC,
              result: AuthAttemptAuthResult.SUCCESS,
              orgId: org.id
            });
          })
          .catch(async (error: unknown) => {
            await recordSignInAudits(deps, signInAuditsOf(error));
            if (appCfg.OTEL_TELEMETRY_COLLECTION_ENABLED) {
              authAttemptCounter.add(1, {
                "infisical.user.email": claims?.email?.toLowerCase(),
                "infisical.organization.id": org.id,
                "infisical.organization.name": org.name,
                "infisical.auth.method": AuthAttemptAuthMethod.OIDC,
                "infisical.auth.result": AuthAttemptAuthResult.FAILURE,
                "client.address": requestContext.get("ip"),
                "user_agent.original": requestContext.get("userAgent")
              });
            }

            recordAuthAttemptMetric({
              startTime: authMetricStartTime,
              method: AuthAttemptAuthMethod.OIDC,
              result: AuthAttemptAuthResult.FAILURE,
              orgId: org.id,
              error
            });

            cb(error);
          });
      }
    );
  };
  const passport = new Authenticator({ key: "oidc", userProperty: "passportUser" });

  /*
  - OIDC protocol cannot work without sessions: https://github.com/panva/node-openid-client/issues/190
  - Current redis usage is not ideal and will eventually have to be refactored to use a better structure
  - Fastify session <> Redis structure is based on the ff: https://github.com/fastify/session/blob/master/examples/redis.js
  */
  const redisStore = new RedisStore({
    client: server.redis,
    prefix: "oidc-session:",
    ttl: 600 // 10 minutes
  });

  await server.register(fastifySession, {
    secret: server.cookieSigningKey,
    store: redisStore,
    cookie: {
      secure: appCfg.HTTPS_ENABLED,
      sameSite: "lax" // we want cookies to be sent to Infisical in redirects originating from IDP server
    }
  });

  await server.register(passport.initialize());
  await server.register(passport.secureSession());

  // redirect to IDP for login
  server.route({
    url: "/login",
    method: "GET",
    config: {
      rateLimit: authRateLimit
    },
    schema: {
      operationId: "redirectOidcLogin",
      querystring: z.object({
        domain: z.string().trim().optional(),
        orgSlug: z.string().trim().optional(),
        callbackPort: z.string().trim().optional()
      })
    },
    preValidation: [
      async (req, res) => {
        const { domain, orgSlug, callbackPort } = req.query as {
          domain?: string;
          orgSlug?: string;
          callbackPort?: string;
        };

        const identifier = domain || orgSlug;
        if (!identifier) {
          throw new RuleViolationError({ message: "Missing domain or orgSlug query parameter" });
        }

        // ensure fresh session state per login attempt
        await req.session.regenerate();

        req.session.set<any>("oidcIdentifier", identifier);
        req.session.set<any>("oidcIdentifierType", domain ? "domain" : "orgSlug");

        if (callbackPort) {
          req.session.set<any>("callbackPort", callbackPort);
        }

        const oidcStrategy = await getOrgAuthStrategy(identifier, domain ? "domain" : "orgSlug", callbackPort);
        return (
          passport.authenticate(oidcStrategy as Strategy, {
            scope: "profile email openid"
          }) as any
        )(req, res);
      }
    ],
    handler: () => {}
  });

  // callback route after login from IDP
  server.route({
    url: "/callback",
    method: "GET",
    schema: {
      operationId: "oidcCallback",
      querystring: z
        .object({
          code: z.string().trim().max(4096).optional(),
          state: z.string().trim().max(4096).optional()
        })
        .passthrough()
    },
    preValidation: [
      async (req, res) => {
        const oidcIdentifier = req.session.get<any>("oidcIdentifier");
        // The login session holds which org the callback belongs to; without it (expired, never
        // started, or already used) there is nothing to resolve the strategy from.
        if (!oidcIdentifier) {
          throw new RuleViolationError({
            message: "Your OIDC login session has expired or was not started. Start the login again."
          });
        }
        const oidcIdentifierType = req.session.get<any>("oidcIdentifierType") || "domain";
        const callbackPort = req.session.get<any>("callbackPort");
        const oidcStrategy = await getOrgAuthStrategy(oidcIdentifier, oidcIdentifierType, callbackPort);

        return (
          passport.authenticate(oidcStrategy as Strategy, {
            failureRedirect: "/api/v1/sso/oidc/login/error",
            session: false,
            failureMessage: true
          }) as any
        )(req, res);
      }
    ],
    handler: async (req, res) => {
      await req.session.destroy();
      const passportResult = req.passportUser;
      const cbPort = passportResult.callbackPort;
      await recordSignInAudits(deps, passportResult.audits);

      if (passportResult.result === ProviderAuthResult.SESSION) {
        void res.setCookie("jid", passportResult.tokens.refresh, {
          httpOnly: true,
          path: "/api",
          sameSite: "strict",
          secure: appCfg.HTTPS_ENABLED
        });
        addAuthOriginDomainCookie(res);
        const sessionUrl = new URL("/login/select-organization", appCfg.SITE_URL);
        if (cbPort) sessionUrl.searchParams.set("callback_port", String(cbPort));
        return res.redirect(sessionUrl.toString());
      }

      if (passportResult.result === ProviderAuthResult.SIGNUP_REQUIRED) {
        const signupUrl = new URL("/signup/sso", appCfg.SITE_URL);
        signupUrl.searchParams.set("token", passportResult.signupToken);
        if (cbPort) signupUrl.searchParams.set("callback_port", String(cbPort));
        return res.redirect(signupUrl.toString());
      }

      throw new Error("Unexpected auth result");
    }
  });

  server.route({
    url: "/login/error",
    method: "GET",
    handler: async (req, res) => {
      const failureMessage = req.session.get<any>("messages");
      await req.session.destroy();

      return res.status(500).send({
        error: "Authentication error",
        details: failureMessage ?? req.query
      });
    }
  });

  server.route({
    method: "GET",
    url: "/manage-group-memberships",
    schema: {
      querystring: z.object({
        orgId: z.string().trim().min(1, "Org ID is required")
      }),
      response: {
        200: z.object({
          isEnabled: z.boolean()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const isEnabled = await oidcSignInService.isManageGroupMembershipsEnabled({
        actor: req.actor,
        orgId: req.query.orgId
      });

      return { isEnabled };
    }
  });
};
