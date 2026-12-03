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

import { isValidLdapFilter } from "@app/domains/domains";
import {
  recordSignInAudits,
  resolveAssertedProfileName,
  signInAuditsOf
} from "@app/domains/platform/user-accounts/ce/module";
import { TLDAPConfig } from "@app/ee/services/ldap-config/ldap-config-types";
import { getConfig } from "@app/lib/config/env";
import { BadRequestError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";
import { writeLimit } from "@app/server/config/rateLimiter";
import { ProviderAuthResult } from "@app/services/auth/auth-type";

export const registerLdapRouter = async (
  server: FastifyZodProvider,
  { isLegacyPath = false }: { isLegacyPath?: boolean } = {}
) => {
  const appCfg = getConfig();
  const passport = new Authenticator({ key: "ldap", userProperty: "passportUser" });
  await server.register(fastifySession, { secret: server.cookieSigningKey });
  await server.register(passport.initialize());
  await server.register(passport.secureSession());

  const getLdapPassportOpts = (req: FastifyRequest, done: any) => {
    const { organizationSlug } = req.body as {
      organizationSlug: string;
    };

    process.nextTick(async () => {
      try {
        const { opts, ldapConfig } = await server.services.ldap.bootLdap(organizationSlug);
        req.ldapConfig = ldapConfig;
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
          if (!user.mail) throw new BadRequestError({ message: "Invalid request. Missing mail attribute on user." });
          const fastifyReq = req as unknown as FastifyRequest;
          const ldapConfig = (req as unknown as FastifyRequest).ldapConfig as TLDAPConfig;

          let groups: { dn: string; cn: string }[] | undefined;
          if (ldapConfig.groupSearchBase) {
            const groupFilter = "(|(memberUid={{.Username}})(member={{.UserDN}})(uniqueMember={{.UserDN}}))";
            const groupSearchFilter = (ldapConfig.groupSearchFilter || groupFilter)
              .replaceAll("{{.Username}}", user.uid)
              .replaceAll("{{.UserDN}}", user.dn);

            if (!isValidLdapFilter(groupSearchFilter)) {
              throw new Error("Generated LDAP search filter is invalid.");
            }

            groups = await server.services.ldapClient.searchGroups(ldapConfig, {
              filter: groupSearchFilter,
              base: ldapConfig.groupSearchBase
            });
          }

          const externalId = ldapConfig.uniqueUserAttribute ? user[ldapConfig.uniqueUserAttribute] : user.uidNumber;
          const username = ldapConfig.uniqueUserAttribute ? externalId : user.uid;

          const callbackPort =
            typeof fastifyReq?.body === "object"
              ? (fastifyReq.body as { callbackPort?: number })?.callbackPort
              : undefined;

          const assertedName = resolveAssertedProfileName({
            givenName: user.givenName,
            familyName: user.sn,
            displayName: user.cn
          });

          const loginResult = await server.services.ldap.ldapLogin({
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
            orgId: (req as unknown as FastifyRequest).ldapConfig.organization
          });

          return cb(null, loginResult);
        } catch (error) {
          logger.error(error);
          await recordSignInAudits(
            {
              auditLogRecorderService: server.services.auditLogRecorderService,
              actorContextService: server.services.actorContextService
            },
            signInAuditsOf(error)
          );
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
      await recordSignInAudits(
        {
          auditLogRecorderService: server.services.auditLogRecorderService,
          actorContextService: server.services.actorContextService
        },
        passportResult.audits
      );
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
        throw new BadRequestError({ message: "Unexpected auth result" });
      }

      return res.status(200).send({ nextUrl });
    }
  });
};
