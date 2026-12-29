import { requestContext } from "@fastify/request-context";
import fastifySession from "@fastify/session";
import RedisStore from "connect-redis";
import { TokenSet } from "openid-client";
import { z } from "zod";

import { PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { recordSignInAudits, ExternalIdentity, signInAuditsOf } from "@app/domains/platform/user-accounts/ce/module";
import { AuthMode } from "@app/lib/auth/actor-types";
import { getConfig } from "@app/lib/config/env";
import { AuthAttemptAuthMethod, AuthAttemptAuthResult, recordUserSignInAttempt } from "@app/lib/telemetry/metrics";
import { authRateLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { IdpMfaSignal } from "../models/idp-mfa-signal";
import { resolveOidcSignInGroups } from "../services/helpers/oidc-group-memberships";
import { TOidcLoginClient } from "../services/oidc-sign-in/service";
import {
  buildOidcAuthorizationRedirect,
  exchangeOidcCallback,
  hasAuthorizationResponse,
  isOidcProtocolFailure,
  isTemporaryProviderFailure
} from "./helpers/oidc-auth-flow";
import {
  adoptLegacySessionCookie,
  consumeOidcFailureMessages,
  expiredOidcSessionError,
  OIDC_SESSION_COOKIE,
  oidcProviderUnavailableError,
  readOidcAuthRequest,
  readPendingOidcContext,
  saveOidcFailureMessage,
  savePendingOidcLogin
} from "./helpers/oidc-login-session";
import { ssoCallbackUrl } from "./helpers/sso-callback";
import { TOidcSignInRouterDeps } from "./types";

const readEmailVerifiedClaim = (value: unknown): boolean | undefined => {
  if (value === true || value === "true") return true;
  if (value === false || value === "false") return false;
  return undefined;
};

export const registerOidcSignInRouter = async (server: FastifyZodProvider, deps: TOidcSignInRouterDeps) => {
  const { oidcSignInService, signUpTelemetry } = deps;
  const appCfg = getConfig();

  const signInWithTokenSet = async ({
    tokenSet,
    loginClient: { client, org, settings },
    callbackPort
  }: {
    tokenSet: TokenSet;
    loginClient: TOidcLoginClient;
    callbackPort?: string;
  }) => {
    const authMetricStartTime = performance.now();
    const claims = tokenSet.claims();
    if (!claims.email) {
      throw new RuleViolationError({ message: "Invalid request. Missing email claim." });
    }

    if (!settings.allowsEmail(claims.email)) {
      throw new PermissionDeniedError({ message: "Email not allowed." });
    }

    const assertedName = ExternalIdentity.resolveAssertedProfileName({
      givenName: claims.given_name,
      familyName: claims.family_name,
      displayName: claims.name
    });
    if (!assertedName) {
      throw new RuleViolationError({ message: "Invalid request. Missing name claim." });
    }

    const email = claims.email.toLowerCase();
    const metricAttributes = {
      "infisical.user.email": email,
      "infisical.organization.id": org.id,
      "infisical.organization.name": org.name,
      "client.address": requestContext.get("ip"),
      "user_agent.original": requestContext.get("userAgent")
    };

    try {
      const groups = await resolveOidcSignInGroups({
        idTokenClaims: claims,
        claimName: settings.groupsClaimName,
        syncsGroups: Boolean(settings.manageGroupMemberships),
        readUserinfo: client.issuer.userinfo_endpoint ? () => client.userinfo(tokenSet) : undefined
      });

      const { newUser, ...loginResult } = await oidcSignInService.signIn({
        email,
        emailVerified: readEmailVerifiedClaim(claims.email_verified),
        externalId: claims.sub,
        firstName: assertedName.firstName,
        lastName: assertedName.lastName,
        orgId: org.id,
        ip: requestContext.get("ip") || "",
        userAgent: requestContext.get("userAgent") || "",
        groups,
        callbackPort,
        manageGroupMemberships: settings.manageGroupMemberships,
        idpMfa: IdpMfaSignal.fromOidc({ claims, config: settings })
      });

      if (newUser) {
        signUpTelemetry.recordSignUp({
          distinctId: newUser.username,
          orgId: org.id,
          username: newUser.username,
          email: newUser.email,
          signupMethod: "oidc"
        });
      }

      recordUserSignInAttempt({
        countAttempt: appCfg.OTEL_TELEMETRY_COLLECTION_ENABLED,
        startTime: authMetricStartTime,
        method: AuthAttemptAuthMethod.OIDC,
        result: AuthAttemptAuthResult.SUCCESS,
        orgId: org.id,
        attributes: { ...metricAttributes, "infisical.user.id": loginResult.userId }
      });

      return loginResult;
    } catch (error) {
      await recordSignInAudits(deps, signInAuditsOf(error));
      recordUserSignInAttempt({
        countAttempt: appCfg.OTEL_TELEMETRY_COLLECTION_ENABLED,
        startTime: authMetricStartTime,
        method: AuthAttemptAuthMethod.OIDC,
        result: AuthAttemptAuthResult.FAILURE,
        orgId: org.id,
        error,
        attributes: metricAttributes
      });
      throw error;
    }
  };

  const redisStore = new RedisStore({
    client: server.redis,
    prefix: "oidc-session:",
    ttl: 600
  });

  // Must be added before the session plugin, whose own onRequest hook reads the cookie.
  server.addHook("onRequest", adoptLegacySessionCookie);
  await server.register(fastifySession, {
    secret: server.cookieSigningKey,
    store: redisStore,
    cookieName: OIDC_SESSION_COOKIE,
    saveUninitialized: false,
    cookie: {
      secure: appCfg.HTTPS_ENABLED,
      sameSite: "lax"
    }
  });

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
    handler: async (req, res) => {
      const { domain, orgSlug, callbackPort } = req.query;
      const identifier = domain || orgSlug;
      if (!identifier) {
        throw new RuleViolationError({ message: "Missing domain or orgSlug query parameter" });
      }
      const identifierType = domain ? "domain" : "orgSlug";

      const { client, supportsPKCE, settings } = await oidcSignInService.buildLoginClient({
        identifier,
        identifierType
      });
      const { authorizationUrl, authRequest } = buildOidcAuthorizationRedirect({
        client,
        supportsPKCE,
        scope: settings.scope || "openid"
      });

      await savePendingOidcLogin(req, { identifier, identifierType, callbackPort, authRequest });
      return res.redirect(authorizationUrl);
    }
  });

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
    handler: async (req, res) => {
      const pending = readPendingOidcContext(req.session);
      const loginClient = await oidcSignInService.buildLoginClient({
        identifier: pending.identifier,
        identifierType: pending.identifierType
      });
      const { client } = loginClient;
      const { issuer } = client.issuer.metadata;

      const callbackParams = client.callbackParams(req.raw);
      if (!hasAuthorizationResponse(callbackParams)) {
        const { authorizationUrl, authRequest } = buildOidcAuthorizationRedirect({
          client,
          supportsPKCE: loginClient.supportsPKCE,
          scope: loginClient.settings.scope || "openid"
        });
        await savePendingOidcLogin(req, { ...pending, authRequest });
        return res.redirect(authorizationUrl);
      }

      const authRequest = readOidcAuthRequest(req.session, issuer);
      if (!authRequest) {
        await req.session.destroy();
        throw expiredOidcSessionError();
      }

      let tokenSet: TokenSet;
      try {
        tokenSet = await exchangeOidcCallback({ client, callbackParams, authRequest });
      } catch (error) {
        if (isTemporaryProviderFailure(error)) throw oidcProviderUnavailableError(error);
        if (isOidcProtocolFailure(error)) {
          await saveOidcFailureMessage(req.session, issuer, error.message);
          return res.redirect("/api/v1/sso/oidc/login/error");
        }
        throw error;
      }
      await req.session.destroy();

      const signIn = await signInWithTokenSet({ tokenSet, loginClient, callbackPort: pending.callbackPort });
      await recordSignInAudits(deps, signIn.audits);

      const nextUrl = ssoCallbackUrl(res, signIn, {
        siteUrl: appCfg.SITE_URL,
        httpsEnabled: appCfg.HTTPS_ENABLED,
        setAuthOriginCookie: true
      });
      if (!nextUrl) throw new Error("Unexpected auth result");
      return res.redirect(nextUrl);
    }
  });

  server.route({
    url: "/login/error",
    method: "GET",
    handler: async (req, res) => {
      const failureMessage = await consumeOidcFailureMessages(req.session);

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
