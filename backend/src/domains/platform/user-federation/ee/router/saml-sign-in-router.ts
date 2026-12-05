/* eslint-disable @typescript-eslint/no-explicit-any */
/* eslint-disable @typescript-eslint/no-unsafe-return */
/* eslint-disable @typescript-eslint/no-unsafe-member-access */
/* eslint-disable @typescript-eslint/no-unsafe-assignment */
/* eslint-disable @typescript-eslint/no-unsafe-call */
/* eslint-disable @typescript-eslint/no-unsafe-argument */
import { Authenticator } from "@fastify/passport";
import { requestContext } from "@fastify/request-context";
import fastifySession from "@fastify/session";
import { MultiSamlStrategy } from "@node-saml/passport-saml";
import { AuthenticateOptions } from "@node-saml/passport-saml/lib/types";
import { z } from "zod";

import { RuleViolationError } from "@app/domains/lib/errors";
// All the any rules are disabled because passport typesense with fastify is really poor
import { recordSignInAudits, signInAuditsOf } from "@app/domains/platform/user-accounts/ce/module";
import { SamlSso } from "@app/lib/api-docs";
import { getConfig } from "@app/lib/config/env";
import { logger } from "@app/lib/logger";
import {
  AuthAttemptAuthMethod,
  AuthAttemptAuthResult,
  authAttemptCounter,
  recordAuthAttemptMetric
} from "@app/lib/telemetry/metrics";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { addAuthOriginDomainCookie } from "@app/server/lib/cookie";
import { ProviderAuthResult } from "@app/services/auth/auth-type";
import { matchIdpMfaSignal } from "@app/services/auth/idp-mfa-signal";

import { SamlAssertion } from "../models/saml-assertion";
import { SamlProviders } from "../models/sso-config-fields";
import { TSamlConfigLookup, TSamlSignIn } from "../services/saml-sign-in/service";
import { TSamlConfigView } from "../services/saml/service";
import { TSamlSignInRouterDeps } from "./types";

type TSAMLConfig = {
  callbackUrl: string;
  entryPoint: string;
  issuer: string;
  idpCert: string;
  audience: string;
  wantAuthnResponseSigned?: boolean;
  wantAssertionsSigned?: boolean;
  disableRequestedAuthnContext?: boolean;
};

// Mounted at /api/v1/sso: SP- and IdP-initiated SAML sign-in and the assertion consumer.
export const registerSamlSignInRouter = async (server: FastifyZodProvider, deps: TSamlSignInRouterDeps) => {
  const { samlSignInService, signUpTelemetry } = deps;
  const appCfg = getConfig();
  const passport = new Authenticator({ key: "saml", userProperty: "passportUser" });
  await server.register(fastifySession, { secret: server.cookieSigningKey });
  await server.register(passport.initialize());
  await server.register(passport.secureSession());
  // Passport resolves the config in getSamlOptions and needs it again in the verify callback of the same request.
  const samlConfigOfRequest = new WeakMap<object, TSamlConfigView>();
  passport.use(
    new MultiSamlStrategy(
      {
        passReqToCallback: true,
        // eslint-disable-next-line
        getSamlOptions: async (req, done) => {
          try {
            const { samlConfigId, domain, orgSlug } = req.params;

            let ssoLookupDetails: TSamlConfigLookup;

            if (domain) {
              ssoLookupDetails = {
                type: "domain",
                domain
              };
            } else if (orgSlug) {
              ssoLookupDetails = {
                type: "orgSlug",
                orgSlug
              };
            } else if (samlConfigId) {
              ssoLookupDetails = {
                type: "ssoId",
                id: samlConfigId
              };
            } else {
              throw new RuleViolationError({ message: "Missing sso identifier or org slug" });
            }

            const ssoConfig = await samlSignInService.findLoginConfig(ssoLookupDetails);
            if (!ssoConfig || !ssoConfig.isActive)
              throw new RuleViolationError({ message: "Failed to authenticate with SAML SSO" });

            const samlConfig: TSAMLConfig = {
              callbackUrl: ssoConfig.acsUrl,
              entryPoint: ssoConfig.entryPoint,
              issuer: ssoConfig.issuer,
              idpCert: ssoConfig.cert,
              audience: ssoConfig.spEntityId
            };
            if (ssoConfig.authProvider === SamlProviders.JUMPCLOUD_SAML) {
              samlConfig.wantAuthnResponseSigned = false;
            }
            if (ssoConfig.authProvider === SamlProviders.AZURE_SAML) {
              samlConfig.disableRequestedAuthnContext = true;
              // Azure AD/Entra ID can be configured to sign only the assertion (not the response).
              // Setting wantAuthnResponseSigned to false allows both "Sign SAML assertion" and
              // "Sign SAML response and assertion" configurations to work.
              samlConfig.wantAuthnResponseSigned = false;
              // RelayState is attacker-controlled: wrap the JSON.parse so a malformed value
              // doesn't crash the auth flow with a 500. Mirrors the defensive shape used
              // for callbackPort parsing below (1KB cap + try/catch + log-and-fall-through).
              const relayState =
                typeof req?.body === "object" ? (req.body as { RelayState?: string })?.RelayState : undefined;
              if (relayState && Buffer.byteLength(relayState) <= 1024) {
                try {
                  if ((JSON.parse(relayState) as { spInitiated?: boolean })?.spInitiated) {
                    samlConfig.audience = `spn:${ssoConfig.issuer}`;
                  }
                } catch (err) {
                  logger.error(err, "RelayState parsing failed in SAML config");
                }
              }
            }
            if (
              ssoConfig.authProvider === SamlProviders.GOOGLE_SAML ||
              ssoConfig.authProvider === SamlProviders.AUTH0_SAML
            ) {
              samlConfig.wantAssertionsSigned = false;
            }

            samlConfigOfRequest.set(req, ssoConfig);
            done(null, samlConfig);
          } catch (error) {
            logger.error(error);
            done(error as Error);
          }
        }
      },
      // eslint-disable-next-line
      async (req, profile, cb) => {
        const authMetricStartTime = performance.now();
        if (!profile) throw new RuleViolationError({ message: "Missing profile" });

        const email =
          profile?.email ??
          // entra sends data in this format
          (profile["http://schemas.xmlsoap.org/ws/2005/05/identity/claims/email"] as string) ??
          (profile?.emailAddress as string); // emailRippling is added because in Rippling the field `email` reserved\

        try {
          const firstName = (profile.firstName ??
            // entra sends data in this format
            profile["http://schemas.xmlsoap.org/ws/2005/05/identity/claims/firstName"]) as string;

          const lastName =
            profile.lastName ?? profile["http://schemas.xmlsoap.org/ws/2005/05/identity/claims/lastName"];

          if (!email || !firstName) {
            logger.info(
              {
                err: new Error("Invalid saml request. Missing email or first name"),
                profile
              },
              `email: ${email} firstName: ${profile.firstName as string}`
            );

            throw new RuleViolationError({
              message:
                "Missing email or first name. Please double check your SAML attribute mapping for the selected provider."
            });
          }

          const userMetadata = Object.keys(profile.attributes || {})
            .map((key) => {
              // for the ones like in format: http://schemas.xmlsoap.org/ws/2005/05/identity/claims/email
              const formatedKey = key.startsWith("http") ? key.split("/").at(-1) || "" : key;
              return {
                key: formatedKey,
                value: String((profile.attributes as Record<string, string>)[key]).substring(0, 1020)
              };
            })
            .filter((el) => el.key && !["email", "firstName", "lastName"].includes(el.key));

          let callbackPort: number | undefined;
          try {
            const relayStatePayload =
              typeof req?.body === "object" ? (req.body as { RelayState?: string })?.RelayState : undefined;
            if (relayStatePayload && Buffer.byteLength(relayStatePayload) <= 1024) {
              callbackPort = Number(JSON.parse(relayStatePayload)?.callbackPort);
            }
          } catch (err) {
            logger.error(err, "Relay state parsing failed");
          }

          const ssoConfig = samlConfigOfRequest.get(req);
          if (!ssoConfig) throw new RuleViolationError({ message: "Failed to authenticate with SAML SSO" });
          const parsedAssertion = profile.getAssertion?.();
          await samlSignInService.consumeAssertion({ samlConfigId: ssoConfig.id, parsedAssertion });

          const idpMfa = matchIdpMfaSignal({
            kind: "saml",
            authnContextClassRefs: SamlAssertion.fromParsed(parsedAssertion).authnContextClassRefs,
            attributes: profile.attributes as Record<string, unknown> | undefined,
            config: ssoConfig
          });

          const loginResult = await samlSignInService.signIn({
            externalId: profile.nameID,
            email: email.toLowerCase(),
            firstName,
            lastName: lastName as string,
            callbackPort: callbackPort || undefined,
            authProvider: ssoConfig.authProvider,
            orgId: ssoConfig.orgId,
            ip: requestContext.get("ip") || "",
            userAgent: requestContext.get("userAgent") || "",
            metadata: userMetadata,
            idpMfa
          });

          if (loginResult.newUser) {
            signUpTelemetry.recordSignUp({
              distinctId: loginResult.newUser.username,
              orgId: loginResult.orgId,
              username: loginResult.newUser.username,
              email: loginResult.newUser.email,
              signupMethod: "saml"
            });
          }

          cb(null, loginResult);

          if (appCfg.OTEL_TELEMETRY_COLLECTION_ENABLED) {
            authAttemptCounter.add(1, {
              "infisical.user.email": email.toLowerCase(),
              "infisical.user.id": loginResult.userId,
              "infisical.organization.id": loginResult.orgId,
              "infisical.organization.name": loginResult.orgName,
              "infisical.auth.method": AuthAttemptAuthMethod.SAML,
              "infisical.auth.result": AuthAttemptAuthResult.SUCCESS,
              "client.address": requestContext.get("ip"),
              "user_agent.original": requestContext.get("userAgent")
            });
          }

          recordAuthAttemptMetric({
            startTime: authMetricStartTime,
            method: AuthAttemptAuthMethod.SAML,
            result: AuthAttemptAuthResult.SUCCESS,
            orgId: loginResult.orgId
          });
        } catch (error) {
          if (appCfg.OTEL_TELEMETRY_COLLECTION_ENABLED && email) {
            authAttemptCounter.add(1, {
              "infisical.user.email": email.toLowerCase(),
              "infisical.auth.method": AuthAttemptAuthMethod.SAML,
              "infisical.auth.result": AuthAttemptAuthResult.FAILURE,
              "client.address": requestContext.get("ip"),
              "user_agent.original": requestContext.get("userAgent")
            });
          }

          recordAuthAttemptMetric({
            startTime: authMetricStartTime,
            method: AuthAttemptAuthMethod.SAML,
            result: AuthAttemptAuthResult.FAILURE,
            error
          });

          logger.error(error);
          await recordSignInAudits(deps, signInAuditsOf(error));
          cb(error as Error);
        }
      },
      () => {}
    )
  );

  server.route({
    url: "/redirect/saml2/organizations/domain/:domain",
    method: "GET",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "redirectSamlByDomain",
      params: z.object({
        domain: z.string().trim()
      }),
      querystring: z.object({
        callback_port: z.string().optional()
      })
    },
    preValidation: (req, res) => {
      const query = req.query as { callback_port?: string };
      return (
        passport.authenticate("saml", {
          failureRedirect: "/",
          additionalParams: {
            RelayState: JSON.stringify({
              spInitiated: true,
              callbackPort: query.callback_port ?? ""
            })
          }
        } as AuthenticateOptions) as any
      )(req, res);
    },
    handler: () => {}
  });

  server.route({
    url: "/redirect/saml2/organizations/:orgSlug",
    method: "GET",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "redirectSamlByOrgSlug",
      params: z.object({
        orgSlug: z.string().trim()
      }),
      querystring: z.object({
        callback_port: z.string().optional()
      })
    },
    preValidation: (req, res) => {
      const query = req.query as { callback_port?: string };
      return (
        passport.authenticate("saml", {
          failureRedirect: "/",
          additionalParams: {
            RelayState: JSON.stringify({
              spInitiated: true,
              callbackPort: query.callback_port ?? ""
            })
          }
        } as AuthenticateOptions) as any
      )(req, res);
    },
    handler: () => {}
  });

  server.route({
    url: "/redirect/saml2/:samlConfigId",
    method: "GET",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "redirectSamlByConfigId",
      params: z.object({
        samlConfigId: z.string().trim()
      }),
      querystring: z.object({
        callback_port: z.string().optional()
      })
    },
    preValidation: (req, res) => {
      const query = req.query as { callback_port?: string };
      return (
        passport.authenticate("saml", {
          failureRedirect: "/",
          additionalParams: {
            RelayState: JSON.stringify({
              spInitiated: true,
              callbackPort: query.callback_port ?? ""
            })
          }
        } as AuthenticateOptions) as any
      )(req, res);
    },
    handler: () => {}
  });

  server.route({
    url: "/saml2/:samlConfigId",
    method: "POST",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "samlAcs",
      consumes: ["application/x-www-form-urlencoded"],
      params: z.object({
        samlConfigId: z.string().trim().describe(SamlSso.ACS.samlConfigId)
      }),
      // Unbounded on purpose: passport reads the body in preValidation, before this schema runs.
      body: z.object({
        SAMLResponse: z.string().optional().describe(SamlSso.ACS.SAMLResponse),
        RelayState: z.string().optional().describe(SamlSso.ACS.RelayState)
      })
    },
    preValidation: passport.authenticate(
      "saml",
      {
        session: false
      },
      async (req, res, err, user) => {
        if (err) {
          throw new RuleViolationError({ message: `Saml authentication failed. ${err?.message}`, cause: err });
        }
        req.passportUser = user as TSamlSignIn;
      }
    ) as any, // this is due to zod type difference
    handler: async (req, res) => {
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

      throw new RuleViolationError({ message: "Unexpected auth result" });
    }
  });
};
