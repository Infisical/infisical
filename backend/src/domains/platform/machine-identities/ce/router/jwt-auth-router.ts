import { z } from "zod";

import { IdentityAuthMethod, IdentityJwtAuthsSchema } from "@app/db/schemas";
import { PostHogEventTypes } from "@app/domains/lib/telemetry";
import { EventType, TAuditLogTrustedIp } from "@app/domains/platform/audit-log/ce/module";
import { ApiDocsTags, JWT_AUTH } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { identityLoginLimit, readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { slugSchema } from "@app/server/lib/schemas";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { JwtConfigurationType } from "../models/jwt-auth";
import { formatCommaSeparatedPolicyValues } from "../models/policy-values";
import { TJwtAuthWithOrg } from "../services/dependencies";
import { identityLoginAudit, loginClientOf } from "./helpers/identity-login-audit";
import { TMachineIdentitiesRouterDeps } from "./types";

const AUTH_METHOD = IdentityAuthMethod.JWT_AUTH;

const validateJwtAuthAudiencesField = z.string().trim().default("").transform(formatCommaSeparatedPolicyValues);

const validateJwtBoundClaimsField = z.record(z.string()).transform((data) => {
  const formattedClaims: Record<string, string> = {};
  Object.keys(data).forEach((key) => {
    formattedClaims[key] = formatCommaSeparatedPolicyValues(data[key]);
  });
  return formattedClaims;
});

const IdentityJwtAuthResponseSchema = IdentityJwtAuthsSchema.omit({
  encryptedJwksCaCert: true,
  encryptedPublicKeys: true
}).extend({
  jwksCaCert: z.string(),
  publicKeys: z.string().array()
});

const CreateBaseSchema = z.object({
  boundIssuer: z.string().trim().default("").describe(JWT_AUTH.ATTACH.boundIssuer),
  boundAudiences: validateJwtAuthAudiencesField.describe(JWT_AUTH.ATTACH.boundAudiences),
  boundClaims: validateJwtBoundClaimsField.describe(JWT_AUTH.ATTACH.boundClaims),
  boundSubject: z.string().trim().default("").describe(JWT_AUTH.ATTACH.boundSubject),
  accessTokenTrustedIps: z
    .object({
      ipAddress: z.string().trim()
    })
    .array()
    .min(1)
    .default([{ ipAddress: "0.0.0.0/0" }, { ipAddress: "::/0" }])
    .describe(JWT_AUTH.ATTACH.accessTokenTrustedIps),
  accessTokenTTL: z.number().int().min(0).max(315360000).default(2592000).describe(JWT_AUTH.ATTACH.accessTokenTTL),
  accessTokenMaxTTL: z
    .number()
    .int()
    .min(0)
    .max(315360000)
    .default(2592000)
    .describe(JWT_AUTH.ATTACH.accessTokenMaxTTL),
  accessTokenNumUsesLimit: z.number().int().min(0).default(0).describe(JWT_AUTH.ATTACH.accessTokenNumUsesLimit)
});

const UpdateBaseSchema = z
  .object({
    boundIssuer: z.string().trim().default("").describe(JWT_AUTH.UPDATE.boundIssuer),
    boundAudiences: validateJwtAuthAudiencesField.describe(JWT_AUTH.UPDATE.boundAudiences),
    boundClaims: validateJwtBoundClaimsField.describe(JWT_AUTH.UPDATE.boundClaims),
    boundSubject: z.string().trim().default("").describe(JWT_AUTH.UPDATE.boundSubject),
    accessTokenTrustedIps: z
      .object({
        ipAddress: z.string().trim()
      })
      .array()
      .min(1)
      .default([{ ipAddress: "0.0.0.0/0" }, { ipAddress: "::/0" }])
      .describe(JWT_AUTH.UPDATE.accessTokenTrustedIps),
    accessTokenTTL: z.number().int().min(0).max(315360000).default(2592000).describe(JWT_AUTH.UPDATE.accessTokenTTL),
    accessTokenMaxTTL: z
      .number()
      .int()
      .min(0)
      .max(315360000)
      .default(2592000)
      .describe(JWT_AUTH.UPDATE.accessTokenMaxTTL),
    accessTokenNumUsesLimit: z.number().int().min(0).default(0).describe(JWT_AUTH.UPDATE.accessTokenNumUsesLimit)
  })
  .partial();

const JwksConfigurationSchema = z.object({
  configurationType: z.literal(JwtConfigurationType.JWKS).describe(JWT_AUTH.ATTACH.configurationType),
  jwksUrl: z.string().trim().url().describe(JWT_AUTH.ATTACH.jwksUrl),
  jwksCaCert: z.string().trim().default("").describe(JWT_AUTH.ATTACH.jwksCaCert),
  publicKeys: z.string().array().optional().default([]).describe(JWT_AUTH.ATTACH.publicKeys)
});

const StaticConfigurationSchema = z.object({
  configurationType: z.literal(JwtConfigurationType.STATIC).describe(JWT_AUTH.ATTACH.configurationType),
  jwksUrl: z.string().trim().optional().default("").describe(JWT_AUTH.ATTACH.jwksUrl),
  jwksCaCert: z.string().trim().optional().default("").describe(JWT_AUTH.ATTACH.jwksCaCert),
  publicKeys: z.string().min(1).array().min(1).describe(JWT_AUTH.ATTACH.publicKeys)
});

const configMetadata = (identityJwtAuth: TJwtAuthWithOrg) => ({
  identityId: identityJwtAuth.identityId,
  configurationType: identityJwtAuth.configurationType,
  jwksUrl: identityJwtAuth.jwksUrl,
  jwksCaCert: identityJwtAuth.jwksCaCert,
  publicKeys: identityJwtAuth.publicKeys,
  boundIssuer: identityJwtAuth.boundIssuer,
  boundAudiences: identityJwtAuth.boundAudiences,
  boundClaims: identityJwtAuth.boundClaims,
  boundSubject: identityJwtAuth.boundSubject,
  accessTokenTTL: identityJwtAuth.accessTokenTTL,
  accessTokenMaxTTL: identityJwtAuth.accessTokenMaxTTL,
  accessTokenTrustedIps: identityJwtAuth.accessTokenTrustedIps as TAuditLogTrustedIp[],
  accessTokenNumUsesLimit: identityJwtAuth.accessTokenNumUsesLimit
});

// Mounted at /api/v1/auth.
export const registerJwtAuthRouter = async (server: FastifyZodProvider, deps: TMachineIdentitiesRouterDeps) => {
  const { jwtAuthService, auditLogRecorderService, telemetry, loginTelemetry } = deps;
  const loginAudit = identityLoginAudit(deps);

  server.route({
    method: "POST",
    url: "/jwt-auth/login",
    config: {
      rateLimit: identityLoginLimit
    },
    schema: {
      hide: false,
      operationId: "loginWithJwtAuth",
      tags: [ApiDocsTags.JwtAuth],
      description: "Login with JWT Auth for machine identity",
      body: z.object({
        identityId: z.string().trim().describe(JWT_AUTH.LOGIN.identityId),
        jwt: z.string().trim(),
        organizationSlug: slugSchema().optional().describe(JWT_AUTH.LOGIN.organizationSlug)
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
    preHandler: (req, reply) => server.identityLoginRateLimit(req, reply, req.body.identityId),
    handler: async (req) => {
      try {
        const { jwtAuth, accessToken, identityAccessToken, identity } = await jwtAuthService.login({
          ...req.body,
          client: loginClientOf(req)
        });

        await loginAudit.succeeded(
          req,
          { identityId: identity.id, name: identity.name, orgId: identity.orgId },
          {
            type: EventType.LOGIN_IDENTITY_JWT_AUTH,
            metadata: {
              identityId: jwtAuth.identityId,
              identityAccessTokenId: identityAccessToken.id,
              identityJwtAuthId: jwtAuth.id
            }
          }
        );
        loginTelemetry.recordLogin({ identityId: identity.id, orgId: identity.orgId, authMethod: AUTH_METHOD });

        return {
          accessToken,
          tokenType: "Bearer" as const,
          expiresIn: jwtAuth.accessTokenTTL,
          accessTokenMaxTTL: jwtAuth.accessTokenMaxTTL
        };
      } catch (error) {
        await loginAudit.refused(req, error, (refused) => ({
          type: EventType.LOGIN_IDENTITY_JWT_AUTH_FAILED,
          metadata: refused
        }));
        throw error;
      }
    }
  });

  server.route({
    method: "POST",
    url: "/jwt-auth/identities/:identityId",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      hide: false,
      operationId: "attachJwtAuth",
      tags: [ApiDocsTags.JwtAuth],
      description: "Attach JWT Auth configuration onto machine identity",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        identityId: z.string().trim().describe(JWT_AUTH.ATTACH.identityId)
      }),
      body: z.discriminatedUnion("configurationType", [
        JwksConfigurationSchema.merge(CreateBaseSchema),
        StaticConfigurationSchema.merge(CreateBaseSchema)
      ]),
      response: {
        200: z.object({
          identityJwtAuth: IdentityJwtAuthResponseSchema
        })
      }
    },
    handler: async (req) => {
      const identityJwtAuth = await jwtAuthService.attach({
        actor: req.actor,
        ...req.body,
        identityId: req.params.identityId
      });

      await auditLogRecorderService.record(req.actor, {
        event: { type: EventType.ADD_IDENTITY_JWT_AUTH, metadata: configMetadata(identityJwtAuth) }
      });
      telemetry.record(req, {
        event: PostHogEventTypes.MachineIdentityAuthMethodAttached,
        organizationId: identityJwtAuth.orgId,
        properties: { identityId: identityJwtAuth.identityId, orgId: identityJwtAuth.orgId, authMethod: AUTH_METHOD }
      });

      return { identityJwtAuth };
    }
  });

  server.route({
    method: "PATCH",
    url: "/jwt-auth/identities/:identityId",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      hide: false,
      operationId: "updateJwtAuth",
      tags: [ApiDocsTags.JwtAuth],
      description: "Update JWT Auth configuration on machine identity",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        identityId: z.string().trim().describe(JWT_AUTH.UPDATE.identityId)
      }),
      body: z.discriminatedUnion("configurationType", [
        JwksConfigurationSchema.merge(UpdateBaseSchema),
        StaticConfigurationSchema.merge(UpdateBaseSchema)
      ]),
      response: {
        200: z.object({
          identityJwtAuth: IdentityJwtAuthResponseSchema
        })
      }
    },
    handler: async (req) => {
      const identityJwtAuth = await jwtAuthService.update({
        actor: req.actor,
        ...req.body,
        identityId: req.params.identityId
      });

      await auditLogRecorderService.record(req.actor, {
        event: { type: EventType.UPDATE_IDENTITY_JWT_AUTH, metadata: configMetadata(identityJwtAuth) }
      });
      telemetry.record(req, {
        event: PostHogEventTypes.MachineIdentityAuthMethodUpdated,
        organizationId: identityJwtAuth.orgId,
        properties: { identityId: identityJwtAuth.identityId, orgId: identityJwtAuth.orgId, authMethod: AUTH_METHOD }
      });

      return { identityJwtAuth };
    }
  });

  server.route({
    method: "GET",
    url: "/jwt-auth/identities/:identityId",
    config: {
      rateLimit: readLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    schema: {
      hide: false,
      operationId: "getJwtAuth",
      tags: [ApiDocsTags.JwtAuth],
      description: "Retrieve JWT Auth configuration on machine identity",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        identityId: z.string().describe(JWT_AUTH.RETRIEVE.identityId)
      }),
      response: {
        200: z.object({
          identityJwtAuth: IdentityJwtAuthResponseSchema
        })
      }
    },
    handler: async (req) => {
      const identityJwtAuth = await jwtAuthService.get({
        identityId: req.params.identityId,
        actor: req.actor
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.GET_IDENTITY_JWT_AUTH,
          metadata: {
            identityId: identityJwtAuth.identityId
          }
        }
      });

      return { identityJwtAuth };
    }
  });

  server.route({
    method: "DELETE",
    url: "/jwt-auth/identities/:identityId",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      hide: false,
      operationId: "deleteJwtAuth",
      tags: [ApiDocsTags.JwtAuth],
      description: "Delete JWT Auth configuration on machine identity",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        identityId: z.string().describe(JWT_AUTH.REVOKE.identityId)
      }),
      response: {
        200: z.object({
          identityJwtAuth: IdentityJwtAuthResponseSchema.omit({
            publicKeys: true,
            jwksCaCert: true
          })
        })
      }
    },
    handler: async (req) => {
      const identityJwtAuth = await jwtAuthService.revoke({
        actor: req.actor,
        identityId: req.params.identityId
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.REVOKE_IDENTITY_JWT_AUTH,
          metadata: {
            identityId: identityJwtAuth.identityId
          }
        }
      });
      telemetry.record(req, {
        event: PostHogEventTypes.MachineIdentityAuthMethodRevoked,
        organizationId: identityJwtAuth.orgId,
        properties: { identityId: identityJwtAuth.identityId, orgId: identityJwtAuth.orgId, authMethod: AUTH_METHOD }
      });

      return { identityJwtAuth };
    }
  });
};
