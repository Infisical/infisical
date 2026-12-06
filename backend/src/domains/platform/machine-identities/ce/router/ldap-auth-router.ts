/* eslint-disable @typescript-eslint/no-explicit-any */
/* eslint-disable @typescript-eslint/no-unsafe-member-access */
/* eslint-disable @typescript-eslint/no-unsafe-call */
/* eslint-disable @typescript-eslint/no-unsafe-argument */
import { Authenticator } from "@fastify/passport";
import fastifySession from "@fastify/session";
import ldapjs from "@infisical/ldapjs";
import { FastifyReply, FastifyRequest } from "fastify";
import LdapStrategy from "passport-ldapauth";
import { z } from "zod";

import { IdentityAuthMethod } from "@app/db/schemas";
import { IdentityLdapAuthsSchema } from "@app/db/schemas/identity-ldap-auths";
import { AuthenticationRefusedError } from "@app/domains/lib/errors";
import { PostHogEventTypes } from "@app/domains/lib/telemetry";
import { EventType, TAuditLogTrustedIp } from "@app/domains/platform/audit-log/ce/module";
import { ApiDocsTags, LDAP_AUTH } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { logger } from "@app/lib/logger";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { slugSchema } from "@app/server/lib/schemas";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { TLdapUser } from "../models/ldap-auth";
import { TLdapBindServer } from "../services/dependencies";
import { identityLoginAudit, loginClientOf } from "./helpers/identity-login-audit";
import { TMachineIdentitiesRouterDeps } from "./types";

const AUTH_METHOD = IdentityAuthMethod.LDAP_AUTH;

export const LdapAllowedFieldSchema = z.object({
  key: z.string().trim(),
  value: z
    .string()
    .trim()
    .transform((val) => val.replace(/\s/g, ""))
});

const isValidLdapFilter = (filter: string) => {
  try {
    ldapjs.parseFilter(filter);
    return true;
  } catch (error) {
    logger.error(error, "Invalid LDAP filter");
    return false;
  }
};

const LdapAuthResponseSchema = IdentityLdapAuthsSchema.omit({
  encryptedBindDN: true,
  encryptedBindPass: true,
  encryptedLdapCaCertificate: true
});

const lockoutSettings = {
  lockoutEnabled: z.boolean().default(true).describe(LDAP_AUTH.ATTACH.lockoutEnabled),
  lockoutThreshold: z.number().min(1).max(30).default(3).describe(LDAP_AUTH.ATTACH.lockoutThreshold),
  lockoutDurationSeconds: z.number().min(30).max(86400).default(300).describe(LDAP_AUTH.ATTACH.lockoutDurationSeconds),
  lockoutCounterResetSeconds: z
    .number()
    .min(5)
    .max(3600)
    .default(30)
    .describe(LDAP_AUTH.ATTACH.lockoutCounterResetSeconds)
};

const attachSettings = {
  searchFilter: z
    .string()
    .trim()
    .min(1)
    .default("(uid={{username}})")
    .refine(isValidLdapFilter, "Invalid LDAP search filter")
    .describe(LDAP_AUTH.ATTACH.searchFilter),
  allowedFields: LdapAllowedFieldSchema.array().optional().describe(LDAP_AUTH.ATTACH.allowedFields),
  ldapCaCertificate: z.string().trim().optional().describe(LDAP_AUTH.ATTACH.ldapCaCertificate),
  accessTokenTrustedIps: z
    .object({
      ipAddress: z.string().trim()
    })
    .array()
    .min(1)
    .default([{ ipAddress: "0.0.0.0/0" }, { ipAddress: "::/0" }])
    .describe(LDAP_AUTH.ATTACH.accessTokenTrustedIps),
  accessTokenTTL: z.number().int().min(0).max(315360000).default(2592000).describe(LDAP_AUTH.ATTACH.accessTokenTTL),
  accessTokenMaxTTL: z
    .number()
    .int()
    .min(1)
    .max(315360000)
    .default(2592000)
    .describe(LDAP_AUTH.ATTACH.accessTokenMaxTTL),
  accessTokenNumUsesLimit: z.number().int().min(0).default(0).describe(LDAP_AUTH.ATTACH.accessTokenNumUsesLimit),
  ...lockoutSettings
};

const ttlWithinMax = (val: { accessTokenTTL: number; accessTokenMaxTTL: number }) =>
  val.accessTokenTTL <= val.accessTokenMaxTTL;

// Mounted at /api/v1/auth.
export const registerLdapAuthRouter = async (server: FastifyZodProvider, deps: TMachineIdentitiesRouterDeps) => {
  const { ldapAuthService, auditLogRecorderService, telemetry, loginTelemetry } = deps;
  const loginAudit = identityLoginAudit(deps);

  const passport = new Authenticator({ key: "ldap-identity-auth", userProperty: "passportMachineIdentity" });
  await server.register(fastifySession, { secret: server.cookieSigningKey });
  await server.register(passport.initialize());
  await server.register(passport.secureSession());

  // The service resolves the server to bind to; passport asks for it again from inside the same request.
  const bindServerOfRequest = new WeakMap<object, TLdapBindServer>();

  const getLdapPassportOpts = (req: FastifyRequest, done: (err: Error | null, options?: unknown) => void) => {
    const bindServer = bindServerOfRequest.get(req);
    if (!bindServer) return done(new AuthenticationRefusedError({ message: "LDAP configuration not found" }));
    return done(null, { server: bindServer, passReqToCallback: true });
  };

  passport.use(
    new LdapStrategy(
      getLdapPassportOpts as any,
      (_req: unknown, user: TLdapUser, cb: (err: null, user: TLdapUser) => void) => cb(null, user)
    )
  );

  const authenticateWithPassport = (req: FastifyRequest, res: FastifyReply): Promise<TLdapUser> =>
    new Promise((resolve, reject) => {
      const authMiddleware = passport.authenticate("ldapauth", { session: false }, ((
        _req: FastifyRequest,
        _res: FastifyReply,
        err: Error | null,
        user: TLdapUser | false
      ) => {
        if (err) return reject(err);
        if (!user) return reject(new AuthenticationRefusedError({ message: "LDAP authentication failed" }));
        return resolve(user);
      }) as any);
      (authMiddleware as any)(req, res);
    });

  server.route({
    method: "POST",
    url: "/ldap-auth/login",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      hide: false,
      operationId: "loginWithLdapAuth",
      tags: [ApiDocsTags.LdapAuth],
      description: "Login with LDAP Auth for machine identity",
      body: z.object({
        identityId: z.string().trim().uuid("Identity ID must be a valid UUID").describe(LDAP_AUTH.LOGIN.identityId),
        username: z
          .string()
          .trim()
          .nonempty("Username is required")
          .max(255, "Username cannot be longer than 255 characters")
          .describe(LDAP_AUTH.LOGIN.username),
        password: z
          .string()
          .trim()
          .nonempty("Password is required")
          .max(1024, "Password cannot be longer than 1024 characters")
          .describe(LDAP_AUTH.LOGIN.password),
        organizationSlug: slugSchema().optional().describe(LDAP_AUTH.LOGIN.organizationSlug)
      }),
      response: {
        200: z.object({
          accessToken: z.string(),
          expiresIn: z.coerce.number(),
          accessTokenMaxTTL: z.coerce.number(),
          tokenType: z.literal("Bearer")
        })
      }
    },
    handler: async (req, res) => {
      const { identityId, username, organizationSlug } = req.body;
      try {
        const { ldapAuth, ldapUser, accessToken, identity } = await ldapAuthService.login({
          identityId,
          username,
          organizationSlug,
          client: loginClientOf(req),
          authenticate: (bindServer) => {
            bindServerOfRequest.set(req, bindServer);
            return authenticateWithPassport(req, res);
          }
        });

        await loginAudit.succeeded(
          req,
          { identityId, name: identity.name, orgId: identity.orgId },
          {
            type: EventType.LOGIN_IDENTITY_LDAP_AUTH,
            metadata: {
              identityId,
              ldapEmail: ldapUser.mail,
              ldapUsername: ldapUser.uid as string
            }
          }
        );
        loginTelemetry.recordLogin({ identityId, orgId: identity.orgId, authMethod: AUTH_METHOD });

        return {
          accessToken,
          tokenType: "Bearer" as const,
          expiresIn: ldapAuth.accessTokenTTL,
          accessTokenMaxTTL: ldapAuth.accessTokenMaxTTL
        };
      } catch (error) {
        await loginAudit.refused(req, error, (refused) => ({
          type: EventType.LOGIN_IDENTITY_LDAP_AUTH_FAILED,
          metadata: refused
        }));
        throw error;
      }
    }
  });

  server.route({
    method: "POST",
    url: "/ldap-auth/identities/:identityId",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      hide: false,
      operationId: "attachLdapAuth",
      tags: [ApiDocsTags.LdapAuth],
      description: "Attach LDAP Auth configuration onto machine identity",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        identityId: z.string().trim().describe(LDAP_AUTH.ATTACH.identityId)
      }),
      body: z.union([
        z
          .object({
            templateId: z.string().trim().describe(LDAP_AUTH.ATTACH.templateId),
            ...attachSettings
          })
          .refine(ttlWithinMax, "Access Token TTL cannot be greater than Access Token Max TTL."),
        z
          .object({
            url: z.string().trim().describe(LDAP_AUTH.ATTACH.url),
            bindDN: z.string().trim().describe(LDAP_AUTH.ATTACH.bindDN),
            bindPass: z.string().trim().describe(LDAP_AUTH.ATTACH.bindPass),
            searchBase: z.string().trim().describe(LDAP_AUTH.ATTACH.searchBase),
            ...attachSettings
          })
          .refine(ttlWithinMax, "Access Token TTL cannot be greater than Access Token Max TTL.")
      ]),
      response: {
        200: z.object({
          identityLdapAuth: LdapAuthResponseSchema
        })
      }
    },
    handler: async (req) => {
      const identityLdapAuth = await ldapAuthService.attach({
        actor: req.actor,
        ...req.body,
        identityId: req.params.identityId
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.ADD_IDENTITY_LDAP_AUTH,
          metadata: {
            identityId: req.params.identityId,
            url: identityLdapAuth.url,
            accessTokenMaxTTL: identityLdapAuth.accessTokenMaxTTL,
            accessTokenTTL: identityLdapAuth.accessTokenTTL,
            accessTokenNumUsesLimit: identityLdapAuth.accessTokenNumUsesLimit,
            allowedFields: req.body.allowedFields,
            templateId: identityLdapAuth.templateId,
            lockoutEnabled: identityLdapAuth.lockoutEnabled,
            lockoutThreshold: identityLdapAuth.lockoutThreshold,
            lockoutDurationSeconds: identityLdapAuth.lockoutDurationSeconds,
            lockoutCounterResetSeconds: identityLdapAuth.lockoutCounterResetSeconds
          }
        }
      });
      telemetry.record(req, {
        event: PostHogEventTypes.MachineIdentityAuthMethodAttached,
        organizationId: identityLdapAuth.orgId,
        properties: { identityId: identityLdapAuth.identityId, orgId: identityLdapAuth.orgId, authMethod: AUTH_METHOD }
      });

      return { identityLdapAuth };
    }
  });

  server.route({
    method: "PATCH",
    url: "/ldap-auth/identities/:identityId",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      hide: false,
      operationId: "updateLdapAuth",
      tags: [ApiDocsTags.LdapAuth],
      description: "Update LDAP Auth configuration on machine identity",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        identityId: z.string().trim().describe(LDAP_AUTH.UPDATE.identityId)
      }),
      body: z
        .object({
          url: z.string().trim().min(1).optional().describe(LDAP_AUTH.UPDATE.url),
          bindDN: z.string().trim().min(1).optional().describe(LDAP_AUTH.UPDATE.bindDN),
          bindPass: z.string().trim().min(1).optional().describe(LDAP_AUTH.UPDATE.bindPass),
          searchBase: z.string().trim().min(1).optional().describe(LDAP_AUTH.UPDATE.searchBase),
          templateId: z.string().trim().optional().describe(LDAP_AUTH.UPDATE.templateId),
          searchFilter: z
            .string()
            .trim()
            .min(1)
            .optional()
            .refine((v) => v === undefined || isValidLdapFilter(v), "Invalid LDAP search filter")
            .describe(LDAP_AUTH.UPDATE.searchFilter),
          allowedFields: LdapAllowedFieldSchema.array().optional().describe(LDAP_AUTH.UPDATE.allowedFields),
          accessTokenTrustedIps: z
            .object({
              ipAddress: z.string().trim()
            })
            .array()
            .min(1)
            .optional()
            .describe(LDAP_AUTH.UPDATE.accessTokenTrustedIps),
          accessTokenTTL: z.number().int().min(0).max(315360000).optional().describe(LDAP_AUTH.UPDATE.accessTokenTTL),
          accessTokenNumUsesLimit: z
            .number()
            .int()
            .min(0)
            .optional()
            .describe(LDAP_AUTH.UPDATE.accessTokenNumUsesLimit),
          accessTokenMaxTTL: z
            .number()
            .int()
            .max(315360000)
            .min(0)
            .optional()
            .describe(LDAP_AUTH.UPDATE.accessTokenMaxTTL),
          lockoutEnabled: z.boolean().optional().describe(LDAP_AUTH.UPDATE.lockoutEnabled),
          lockoutThreshold: z.number().min(1).max(30).optional().describe(LDAP_AUTH.UPDATE.lockoutThreshold),
          lockoutDurationSeconds: z
            .number()
            .min(30)
            .max(86400)
            .optional()
            .describe(LDAP_AUTH.UPDATE.lockoutDurationSeconds),
          lockoutCounterResetSeconds: z
            .number()
            .min(5)
            .max(3600)
            .optional()
            .describe(LDAP_AUTH.UPDATE.lockoutCounterResetSeconds)
        })
        .refine(
          (val) => (val.accessTokenMaxTTL && val.accessTokenTTL ? val.accessTokenTTL <= val.accessTokenMaxTTL : true),
          "Access Token TTL cannot be greater than Access Token Max TTL."
        ),
      response: {
        200: z.object({
          identityLdapAuth: LdapAuthResponseSchema
        })
      }
    },
    handler: async (req) => {
      const identityLdapAuth = await ldapAuthService.update({
        actor: req.actor,
        ...req.body,
        identityId: req.params.identityId
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.UPDATE_IDENTITY_LDAP_AUTH,
          metadata: {
            identityId: req.params.identityId,
            url: identityLdapAuth.url,
            accessTokenMaxTTL: identityLdapAuth.accessTokenMaxTTL,
            accessTokenTTL: identityLdapAuth.accessTokenTTL,
            accessTokenNumUsesLimit: identityLdapAuth.accessTokenNumUsesLimit,
            accessTokenTrustedIps: identityLdapAuth.accessTokenTrustedIps as TAuditLogTrustedIp[],
            allowedFields: req.body.allowedFields,
            templateId: identityLdapAuth.templateId,
            lockoutEnabled: identityLdapAuth.lockoutEnabled,
            lockoutThreshold: identityLdapAuth.lockoutThreshold,
            lockoutDurationSeconds: identityLdapAuth.lockoutDurationSeconds,
            lockoutCounterResetSeconds: identityLdapAuth.lockoutCounterResetSeconds
          }
        }
      });
      telemetry.record(req, {
        event: PostHogEventTypes.MachineIdentityAuthMethodUpdated,
        organizationId: identityLdapAuth.orgId,
        properties: { identityId: identityLdapAuth.identityId, orgId: identityLdapAuth.orgId, authMethod: AUTH_METHOD }
      });

      return { identityLdapAuth };
    }
  });

  server.route({
    method: "GET",
    url: "/ldap-auth/identities/:identityId",
    config: {
      rateLimit: readLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      hide: false,
      operationId: "getLdapAuth",
      tags: [ApiDocsTags.LdapAuth],
      description: "Retrieve LDAP Auth configuration on machine identity",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        identityId: z.string().trim().describe(LDAP_AUTH.RETRIEVE.identityId)
      }),
      response: {
        200: z.object({
          identityLdapAuth: LdapAuthResponseSchema.extend({
            bindDN: z.string(),
            ldapCaCertificate: z.string().optional(),
            templateId: z.string().optional().nullable()
          })
        })
      }
    },
    handler: async (req) => {
      const identityLdapAuth = await ldapAuthService.get({
        identityId: req.params.identityId,
        actor: req.actor
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.GET_IDENTITY_LDAP_AUTH,
          metadata: {
            identityId: identityLdapAuth.identityId
          }
        }
      });

      return { identityLdapAuth };
    }
  });

  server.route({
    method: "DELETE",
    url: "/ldap-auth/identities/:identityId",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      hide: false,
      operationId: "deleteLdapAuth",
      tags: [ApiDocsTags.LdapAuth],
      description: "Delete LDAP Auth configuration on machine identity",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        identityId: z.string().trim().describe(LDAP_AUTH.REVOKE.identityId)
      }),
      response: {
        200: z.object({
          identityLdapAuth: LdapAuthResponseSchema
        })
      }
    },
    handler: async (req) => {
      const identityLdapAuth = await ldapAuthService.revoke({
        actor: req.actor,
        identityId: req.params.identityId
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.REVOKE_IDENTITY_LDAP_AUTH,
          metadata: {
            identityId: identityLdapAuth.identityId
          }
        }
      });
      telemetry.record(req, {
        event: PostHogEventTypes.MachineIdentityAuthMethodRevoked,
        organizationId: identityLdapAuth.orgId,
        properties: { identityId: identityLdapAuth.identityId, orgId: identityLdapAuth.orgId, authMethod: AUTH_METHOD }
      });

      return { identityLdapAuth };
    }
  });

  server.route({
    method: "POST",
    url: "/ldap-auth/identities/:identityId/clear-lockouts",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      hide: false,
      operationId: "clearLdapAuthLockouts",
      tags: [ApiDocsTags.LdapAuth],
      description: "Clear LDAP Auth Lockouts for machine identity",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        identityId: z.string().describe(LDAP_AUTH.CLEAR_CLIENT_LOCKOUTS.identityId)
      }),
      response: {
        200: z.object({
          deleted: z.number()
        })
      }
    },
    handler: async (req) => {
      const clearLockoutsData = await ldapAuthService.clearLockouts({
        actor: req.actor,
        identityId: req.params.identityId
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.CLEAR_IDENTITY_LDAP_AUTH_LOCKOUTS,
          metadata: {
            identityId: clearLockoutsData.identityId
          }
        }
      });

      return clearLockoutsData;
    }
  });
};
