import RE2 from "re2";
import { z } from "zod";

import { IdentitySpiffeAuthsSchema } from "@app/db/schemas";
import { EventType, TAuditLogTrustedIp } from "@app/domains/platform/audit-log/ce/module";
import { ApiDocsTags, SPIFFE_AUTH } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { identityLoginLimit, readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { slugSchema } from "@app/server/lib/schemas";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { SpiffeTrustBundleProfile } from "../models/spiffe-auth";
import { TSpiffeAuthWithOrg } from "../services/dependencies";
import { identityLoginAudit, loginClientOf } from "./helpers/identity-login-audit";
import { TMachineIdentitiesRouterDeps } from "./types";

const joinCommaSeparated = (data: string) =>
  data
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean)
    .join(", ");

const validateSpiffeAllowedAudiencesField = z
  .string()
  .trim()
  .min(1, "At least one audience is required")
  .transform(joinCommaSeparated);

const validateSpiffeAllowedIdsField = z
  .string()
  .trim()
  .min(1, "At least one SPIFFE ID pattern is required")
  .transform(joinCommaSeparated);

const TRUST_DOMAIN_REGEX = new RE2("^[a-zA-Z0-9]([a-zA-Z0-9.-]*[a-zA-Z0-9])?$");

const validateTrustDomain = z
  .string()
  .trim()
  .min(1, "Trust domain is required")
  .refine((val) => TRUST_DOMAIN_REGEX.test(val), "Invalid trust domain format");

const StaticTrustBundleSchema = z.object({
  profile: z.literal(SpiffeTrustBundleProfile.STATIC).describe(SPIFFE_AUTH.ATTACH.trustBundleDistribution.profile),
  bundle: z.string().min(1).describe(SPIFFE_AUTH.ATTACH.trustBundleDistribution.bundle)
});

const HttpsWebBundleSchema = z.object({
  profile: z
    .literal(SpiffeTrustBundleProfile.HTTPS_WEB_BUNDLE)
    .describe(SPIFFE_AUTH.ATTACH.trustBundleDistribution.profile),
  endpointUrl: z
    .string()
    .trim()
    .url()
    .refine((url) => url.startsWith("https://"), "Bundle endpoint URL must use HTTPS")
    .describe(SPIFFE_AUTH.ATTACH.trustBundleDistribution.endpointUrl),
  caCert: z.string().optional().describe(SPIFFE_AUTH.ATTACH.trustBundleDistribution.caCert),
  refreshHintSeconds: z
    .number()
    .int()
    .min(0)
    .default(3600)
    .describe(SPIFFE_AUTH.ATTACH.trustBundleDistribution.refreshHintSeconds)
});

const TrustBundleDistributionSchema = z.discriminatedUnion("profile", [StaticTrustBundleSchema, HttpsWebBundleSchema]);

const StaticTrustBundleResponseSchema = z.object({
  profile: z.literal(SpiffeTrustBundleProfile.STATIC),
  bundle: z.string()
});

const HttpsWebBundleResponseSchema = z.object({
  profile: z.literal(SpiffeTrustBundleProfile.HTTPS_WEB_BUNDLE),
  endpointUrl: z.string(),
  caCert: z.string(),
  refreshHintSeconds: z.number(),
  cachedBundleLastRefreshedAt: z.date().nullable().optional()
});

const TrustBundleDistributionResponseSchema = z.discriminatedUnion("profile", [
  StaticTrustBundleResponseSchema,
  HttpsWebBundleResponseSchema
]);

const IdentitySpiffeAuthResponseSchema = IdentitySpiffeAuthsSchema.pick({
  id: true,
  identityId: true,
  trustDomain: true,
  allowedSpiffeIds: true,
  allowedAudiences: true,
  accessTokenTTL: true,
  accessTokenMaxTTL: true,
  accessTokenNumUsesLimit: true,
  accessTokenTrustedIps: true,
  createdAt: true,
  updatedAt: true
}).extend({
  trustBundleDistribution: TrustBundleDistributionResponseSchema
});

const CommonCreateFields = z.object({
  trustDomain: validateTrustDomain.describe(SPIFFE_AUTH.ATTACH.trustDomain),
  allowedSpiffeIds: validateSpiffeAllowedIdsField.describe(SPIFFE_AUTH.ATTACH.allowedSpiffeIds),
  allowedAudiences: validateSpiffeAllowedAudiencesField.describe(SPIFFE_AUTH.ATTACH.allowedAudiences),
  trustBundleDistribution: TrustBundleDistributionSchema,
  accessTokenTrustedIps: z
    .object({
      ipAddress: z.string().trim()
    })
    .array()
    .min(1)
    .default([{ ipAddress: "0.0.0.0/0" }, { ipAddress: "::/0" }])
    .describe(SPIFFE_AUTH.ATTACH.accessTokenTrustedIps),
  accessTokenTTL: z.number().int().min(0).max(315360000).default(2592000).describe(SPIFFE_AUTH.ATTACH.accessTokenTTL),
  accessTokenMaxTTL: z
    .number()
    .int()
    .min(0)
    .max(315360000)
    .default(2592000)
    .describe(SPIFFE_AUTH.ATTACH.accessTokenMaxTTL),
  accessTokenNumUsesLimit: z.number().int().min(0).default(0).describe(SPIFFE_AUTH.ATTACH.accessTokenNumUsesLimit)
});

const CommonUpdateFields = CommonCreateFields.partial();

const configMetadata = (identitySpiffeAuth: TSpiffeAuthWithOrg) => ({
  identityId: identitySpiffeAuth.identityId,
  trustDomain: identitySpiffeAuth.trustDomain,
  allowedSpiffeIds: identitySpiffeAuth.allowedSpiffeIds,
  allowedAudiences: identitySpiffeAuth.allowedAudiences,
  configurationType: identitySpiffeAuth.trustBundleDistribution.profile,
  accessTokenTTL: identitySpiffeAuth.accessTokenTTL,
  accessTokenMaxTTL: identitySpiffeAuth.accessTokenMaxTTL,
  accessTokenTrustedIps: identitySpiffeAuth.accessTokenTrustedIps as TAuditLogTrustedIp[],
  accessTokenNumUsesLimit: identitySpiffeAuth.accessTokenNumUsesLimit
});

// Mounted at /api/v1/auth. SPIFFE Auth never sent telemetry, so its routes send none.
export const registerSpiffeAuthRouter = async (server: FastifyZodProvider, deps: TMachineIdentitiesRouterDeps) => {
  const { spiffeAuthService, auditLogRecorderService } = deps;
  const loginAudit = identityLoginAudit(deps);

  server.route({
    method: "POST",
    url: "/spiffe-auth/login",
    config: {
      rateLimit: identityLoginLimit
    },
    schema: {
      hide: false,
      operationId: "loginWithSpiffeAuth",
      tags: [ApiDocsTags.SpiffeAuth],
      description: "Login with SPIFFE Auth (JWT-SVID) for machine identity",
      body: z.object({
        identityId: z.string().trim().describe(SPIFFE_AUTH.LOGIN.identityId),
        jwt: z.string().trim().describe(SPIFFE_AUTH.LOGIN.jwt),
        organizationSlug: slugSchema().optional().describe(SPIFFE_AUTH.LOGIN.organizationSlug)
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
        const { spiffeAuth, accessToken, identityAccessToken, identity } = await spiffeAuthService.login({
          ...req.body,
          client: loginClientOf(req)
        });

        await loginAudit.succeeded(
          req,
          { identityId: identity.id, name: identity.name, orgId: identity.orgId },
          {
            type: EventType.LOGIN_IDENTITY_SPIFFE_AUTH,
            metadata: {
              identityId: spiffeAuth.identityId,
              identityAccessTokenId: identityAccessToken.id,
              identitySpiffeAuthId: spiffeAuth.id
            }
          }
        );

        return {
          accessToken,
          tokenType: "Bearer" as const,
          expiresIn: spiffeAuth.accessTokenTTL,
          accessTokenMaxTTL: spiffeAuth.accessTokenMaxTTL
        };
      } catch (error) {
        await loginAudit.refused(req, error, (refused) => ({
          type: EventType.LOGIN_IDENTITY_SPIFFE_AUTH_FAILED,
          metadata: refused
        }));
        throw error;
      }
    }
  });

  server.route({
    method: "POST",
    url: "/spiffe-auth/identities/:identityId",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      hide: false,
      operationId: "attachSpiffeAuth",
      tags: [ApiDocsTags.SpiffeAuth],
      description: "Attach SPIFFE Auth configuration onto machine identity",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        identityId: z.string().trim().describe(SPIFFE_AUTH.ATTACH.identityId)
      }),
      body: CommonCreateFields,
      response: {
        200: z.object({
          identitySpiffeAuth: IdentitySpiffeAuthResponseSchema
        })
      }
    },
    handler: async (req) => {
      const identitySpiffeAuth = await spiffeAuthService.attach({
        actor: req.actor,
        ...req.body,
        identityId: req.params.identityId
      });

      await auditLogRecorderService.record(req.actor, {
        event: { type: EventType.ADD_IDENTITY_SPIFFE_AUTH, metadata: configMetadata(identitySpiffeAuth) }
      });

      return { identitySpiffeAuth };
    }
  });

  server.route({
    method: "PATCH",
    url: "/spiffe-auth/identities/:identityId",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      hide: false,
      operationId: "updateSpiffeAuth",
      tags: [ApiDocsTags.SpiffeAuth],
      description: "Update SPIFFE Auth configuration on machine identity",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        identityId: z.string().trim().describe(SPIFFE_AUTH.UPDATE.identityId)
      }),
      body: CommonUpdateFields,
      response: {
        200: z.object({
          identitySpiffeAuth: IdentitySpiffeAuthResponseSchema
        })
      }
    },
    handler: async (req) => {
      const identitySpiffeAuth = await spiffeAuthService.update({
        actor: req.actor,
        ...req.body,
        identityId: req.params.identityId
      });

      await auditLogRecorderService.record(req.actor, {
        event: { type: EventType.UPDATE_IDENTITY_SPIFFE_AUTH, metadata: configMetadata(identitySpiffeAuth) }
      });

      return { identitySpiffeAuth };
    }
  });

  server.route({
    method: "GET",
    url: "/spiffe-auth/identities/:identityId",
    config: {
      rateLimit: readLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    schema: {
      hide: false,
      operationId: "getSpiffeAuth",
      tags: [ApiDocsTags.SpiffeAuth],
      description: "Retrieve SPIFFE Auth configuration on machine identity",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        identityId: z.string().describe(SPIFFE_AUTH.RETRIEVE.identityId)
      }),
      response: {
        200: z.object({
          identitySpiffeAuth: IdentitySpiffeAuthResponseSchema
        })
      }
    },
    handler: async (req) => {
      const identitySpiffeAuth = await spiffeAuthService.get({
        identityId: req.params.identityId,
        actor: req.actor
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.GET_IDENTITY_SPIFFE_AUTH,
          metadata: {
            identityId: identitySpiffeAuth.identityId
          }
        }
      });

      return { identitySpiffeAuth };
    }
  });

  server.route({
    method: "POST",
    url: "/spiffe-auth/identities/:identityId/refresh-bundle",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      hide: false,
      operationId: "refreshSpiffeBundle",
      tags: [ApiDocsTags.SpiffeAuth],
      description: "Force-refresh the cached SPIFFE trust bundle for a remote-configured machine identity",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        identityId: z.string().trim().describe(SPIFFE_AUTH.REFRESH.identityId)
      }),
      response: {
        200: z.object({
          identitySpiffeAuth: IdentitySpiffeAuthResponseSchema
        })
      }
    },
    handler: async (req) => {
      const identitySpiffeAuth = await spiffeAuthService.refreshBundle({
        identityId: req.params.identityId,
        actor: req.actor
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.REFRESH_IDENTITY_SPIFFE_AUTH_BUNDLE,
          metadata: {
            identityId: identitySpiffeAuth.identityId
          }
        }
      });

      return { identitySpiffeAuth };
    }
  });

  server.route({
    method: "DELETE",
    url: "/spiffe-auth/identities/:identityId",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      hide: false,
      operationId: "deleteSpiffeAuth",
      tags: [ApiDocsTags.SpiffeAuth],
      description: "Delete SPIFFE Auth configuration on machine identity",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        identityId: z.string().describe(SPIFFE_AUTH.REVOKE.identityId)
      }),
      response: {
        200: z.object({
          identitySpiffeAuth: IdentitySpiffeAuthResponseSchema
        })
      }
    },
    handler: async (req) => {
      const identitySpiffeAuth = await spiffeAuthService.revoke({
        actor: req.actor,
        identityId: req.params.identityId
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.REVOKE_IDENTITY_SPIFFE_AUTH,
          metadata: {
            identityId: identitySpiffeAuth.identityId
          }
        }
      });

      return { identitySpiffeAuth };
    }
  });
};
