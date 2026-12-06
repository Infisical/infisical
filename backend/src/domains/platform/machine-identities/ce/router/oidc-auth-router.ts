import { z } from "zod";

import { IdentityAuthMethod, IdentityOidcAuthsSchema } from "@app/db/schemas";
import { PostHogEventTypes } from "@app/domains/lib/telemetry";
import { EventType, TAuditLogTrustedIp } from "@app/domains/platform/audit-log/ce/module";
import { ApiDocsTags, OIDC_AUTH } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { identityLoginLimit, readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { slugSchema } from "@app/server/lib/schemas";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { OIDC_TEMPLATE_BINDING_REQUIRED_MESSAGE } from "../models/oidc-auth";
import { formatCommaSeparatedPolicyValues } from "../models/policy-values";
import { TOidcAuthWithOrg } from "../services/dependencies";
import { identityLoginAudit, loginClientOf } from "./helpers/identity-login-audit";
import { TMachineIdentitiesRouterDeps } from "./types";

const AUTH_METHOD = IdentityAuthMethod.OIDC_AUTH;

const validateOidcAuthAudiencesField = z.string().trim().default("").transform(formatCommaSeparatedPolicyValues);

// No default, so a template attach can tell audiences the caller sent from an omitted field.
const validateOidcAuthAudiencesFieldOptional = z.string().trim().transform(formatCommaSeparatedPolicyValues).optional();

const validateOidcBoundClaimsField = z.record(z.string()).transform((data) => {
  const formattedClaims: Record<string, string> = {};
  Object.keys(data).forEach((key) => {
    formattedClaims[key] = formatCommaSeparatedPolicyValues(data[key]);
  });
  return formattedClaims;
});

const TEMPLATE_MANAGED_OIDC_AUTH_FIELDS = ["oidcDiscoveryUrl", "boundIssuer", "boundAudiences", "caCert"] as const;

const rejectTemplateManagedOidcFields = (data: Record<string, unknown>, ctx: z.RefinementCtx) => {
  TEMPLATE_MANAGED_OIDC_AUTH_FIELDS.forEach((field) => {
    if (data[field] !== undefined) {
      ctx.addIssue({
        path: [field],
        code: z.ZodIssueCode.custom,
        message: `${field} is managed by the auth template and cannot be provided`
      });
    }
  });
};

const IdentityOidcAuthResponseSchema = IdentityOidcAuthsSchema.pick({
  id: true,
  accessTokenTTL: true,
  accessTokenMaxTTL: true,
  accessTokenNumUsesLimit: true,
  accessTokenTrustedIps: true,
  identityId: true,
  oidcDiscoveryUrl: true,
  boundIssuer: true,
  boundAudiences: true,
  boundClaims: true,
  claimMetadataMapping: true,
  boundSubject: true,
  templateId: true,
  createdAt: true,
  updatedAt: true
}).extend({
  caCert: z.string()
});

const MAX_OIDC_CLAIM_SIZE = 32_768;

const configMetadata = (identityOidcAuth: TOidcAuthWithOrg) => ({
  identityId: identityOidcAuth.identityId,
  templateId: identityOidcAuth.templateId,
  templateName: identityOidcAuth.templateName,
  oidcDiscoveryUrl: identityOidcAuth.oidcDiscoveryUrl,
  caCert: identityOidcAuth.caCert,
  boundIssuer: identityOidcAuth.boundIssuer,
  boundAudiences: identityOidcAuth.boundAudiences,
  boundClaims: identityOidcAuth.boundClaims,
  claimMetadataMapping: identityOidcAuth.claimMetadataMapping as Record<string, string>,
  boundSubject: identityOidcAuth.boundSubject as string,
  accessTokenTTL: identityOidcAuth.accessTokenTTL,
  accessTokenMaxTTL: identityOidcAuth.accessTokenMaxTTL,
  accessTokenTrustedIps: identityOidcAuth.accessTokenTrustedIps as TAuditLogTrustedIp[],
  accessTokenNumUsesLimit: identityOidcAuth.accessTokenNumUsesLimit
});

// Mounted at /api/v1/auth.
export const registerOidcAuthRouter = async (server: FastifyZodProvider, deps: TMachineIdentitiesRouterDeps) => {
  const { oidcAuthService, auditLogRecorderService, telemetry, loginTelemetry } = deps;
  const loginAudit = identityLoginAudit(deps);

  server.route({
    method: "POST",
    url: "/oidc-auth/login",
    config: {
      rateLimit: identityLoginLimit
    },
    schema: {
      hide: false,
      operationId: "loginWithOidcAuth",
      tags: [ApiDocsTags.OidcAuth],
      description: "Login with OIDC Auth for machine identity",
      body: z.object({
        identityId: z.string().trim().describe(OIDC_AUTH.LOGIN.identityId),
        jwt: z.string().trim(),
        organizationSlug: slugSchema().optional().describe(OIDC_AUTH.LOGIN.organizationSlug)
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
        const { oidcAuth, accessToken, identityAccessToken, identity, oidcTokenData } = await oidcAuthService.login({
          ...req.body,
          client: loginClientOf(req)
        });

        await loginAudit.succeeded(
          req,
          { identityId: identity.id, name: identity.name, orgId: identity.orgId },
          {
            type: EventType.LOGIN_IDENTITY_OIDC_AUTH,
            metadata: {
              identityId: oidcAuth.identityId,
              identityAccessTokenId: identityAccessToken.id,
              identityOidcAuthId: oidcAuth.id,
              oidcClaimsReceived:
                Buffer.from(JSON.stringify(oidcTokenData), "utf8").byteLength < MAX_OIDC_CLAIM_SIZE
                  ? oidcTokenData
                  : { payload: "Error: Payload exceeds 32KB, provided oidc claim not recorded in audit log." }
            }
          }
        );
        loginTelemetry.recordLogin({ identityId: identity.id, orgId: identity.orgId, authMethod: AUTH_METHOD });

        return {
          accessToken,
          tokenType: "Bearer" as const,
          expiresIn: oidcAuth.accessTokenTTL,
          accessTokenMaxTTL: oidcAuth.accessTokenMaxTTL
        };
      } catch (error) {
        await loginAudit.refused(req, error, (refused) => ({
          type: EventType.LOGIN_IDENTITY_OIDC_AUTH_FAILED,
          metadata: refused
        }));
        throw error;
      }
    }
  });

  server.route({
    method: "POST",
    url: "/oidc-auth/identities/:identityId",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      hide: false,
      operationId: "attachOidcAuth",
      tags: [ApiDocsTags.OidcAuth],
      description: "Attach OIDC Auth configuration onto machine identity",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        identityId: z.string().trim().describe(OIDC_AUTH.ATTACH.identityId)
      }),
      body: z
        .object({
          templateId: z.string().uuid().optional().describe(OIDC_AUTH.ATTACH.templateId),
          // No defaults on the template managed fields: a template attach must be able to refuse them.
          oidcDiscoveryUrl: z.string().url().min(1).optional().describe(OIDC_AUTH.ATTACH.oidcDiscoveryUrl),
          caCert: z.string().trim().optional().describe(OIDC_AUTH.ATTACH.caCert),
          boundIssuer: z.string().min(1).optional().describe(OIDC_AUTH.ATTACH.boundIssuer),
          boundAudiences: validateOidcAuthAudiencesFieldOptional.describe(OIDC_AUTH.ATTACH.boundAudiences),
          boundClaims: validateOidcBoundClaimsField.describe(OIDC_AUTH.ATTACH.boundClaims),
          claimMetadataMapping: validateOidcBoundClaimsField.describe(OIDC_AUTH.ATTACH.claimMetadataMapping).optional(),
          boundSubject: z.string().optional().default("").describe(OIDC_AUTH.ATTACH.boundSubject),
          accessTokenTrustedIps: z
            .object({
              ipAddress: z.string().trim()
            })
            .array()
            .min(1)
            .default([{ ipAddress: "0.0.0.0/0" }, { ipAddress: "::/0" }])
            .describe(OIDC_AUTH.ATTACH.accessTokenTrustedIps),
          accessTokenTTL: z
            .number()
            .int()
            .min(0)
            .max(315360000)
            .default(2592000)
            .describe(OIDC_AUTH.ATTACH.accessTokenTTL),
          accessTokenMaxTTL: z
            .number()
            .int()
            .min(0)
            .max(315360000)
            .default(2592000)
            .describe(OIDC_AUTH.ATTACH.accessTokenMaxTTL),
          accessTokenNumUsesLimit: z.number().int().min(0).default(0).describe(OIDC_AUTH.ATTACH.accessTokenNumUsesLimit)
        })
        .superRefine((data, ctx) => {
          if (data.templateId) {
            rejectTemplateManagedOidcFields(data, ctx);
            // The template only pins the issuer, so without a binding any token it signs would log in.
            if (!data.boundSubject && Object.keys(data.boundClaims ?? {}).length === 0) {
              ctx.addIssue({
                path: ["boundSubject"],
                code: z.ZodIssueCode.custom,
                message: OIDC_TEMPLATE_BINDING_REQUIRED_MESSAGE
              });
            }
          } else {
            if (data.oidcDiscoveryUrl === undefined) {
              ctx.addIssue({
                path: ["oidcDiscoveryUrl"],
                code: z.ZodIssueCode.custom,
                message: "OIDC discovery URL is required when not using an auth template"
              });
            }
            if (data.boundIssuer === undefined) {
              ctx.addIssue({
                path: ["boundIssuer"],
                code: z.ZodIssueCode.custom,
                message: "Issuer is required when not using an auth template"
              });
            }
          }

          if (data.accessTokenTTL > data.accessTokenMaxTTL) {
            ctx.addIssue({
              path: ["accessTokenTTL"],
              code: z.ZodIssueCode.custom,
              message: "Access Token TTL cannot be greater than Access Token Max TTL."
            });
          }
        }),
      response: {
        200: z.object({
          identityOidcAuth: IdentityOidcAuthResponseSchema
        })
      }
    },
    handler: async (req) => {
      const identityOidcAuth = await oidcAuthService.attach({
        actor: req.actor,
        ...req.body,
        identityId: req.params.identityId
      });

      await auditLogRecorderService.record(req.actor, {
        event: { type: EventType.ADD_IDENTITY_OIDC_AUTH, metadata: configMetadata(identityOidcAuth) }
      });
      telemetry.record(req, {
        event: PostHogEventTypes.MachineIdentityAuthMethodAttached,
        organizationId: identityOidcAuth.orgId,
        properties: { identityId: identityOidcAuth.identityId, orgId: identityOidcAuth.orgId, authMethod: AUTH_METHOD }
      });

      return { identityOidcAuth };
    }
  });

  server.route({
    method: "PATCH",
    url: "/oidc-auth/identities/:identityId",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      hide: false,
      operationId: "updateOidcAuth",
      tags: [ApiDocsTags.OidcAuth],
      description: "Update OIDC Auth configuration on machine identity",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        identityId: z.string().trim().describe(OIDC_AUTH.UPDATE.identityId)
      }),
      body: z
        .object({
          oidcDiscoveryUrl: z.string().url().min(1).describe(OIDC_AUTH.UPDATE.oidcDiscoveryUrl),
          caCert: z.string().trim().default("").describe(OIDC_AUTH.UPDATE.caCert),
          boundIssuer: z.string().min(1).describe(OIDC_AUTH.UPDATE.boundIssuer),
          boundAudiences: validateOidcAuthAudiencesField.describe(OIDC_AUTH.UPDATE.boundAudiences),
          boundClaims: validateOidcBoundClaimsField.describe(OIDC_AUTH.UPDATE.boundClaims),
          claimMetadataMapping: validateOidcBoundClaimsField.describe(OIDC_AUTH.UPDATE.claimMetadataMapping).optional(),
          boundSubject: z.string().optional().default("").describe(OIDC_AUTH.UPDATE.boundSubject),
          accessTokenTrustedIps: z
            .object({
              ipAddress: z.string().trim()
            })
            .array()
            .min(1)
            .default([{ ipAddress: "0.0.0.0/0" }, { ipAddress: "::/0" }])
            .describe(OIDC_AUTH.UPDATE.accessTokenTrustedIps),
          accessTokenTTL: z
            .number()
            .int()
            .min(0)
            .max(315360000)
            .default(2592000)
            .describe(OIDC_AUTH.UPDATE.accessTokenTTL),
          accessTokenMaxTTL: z
            .number()
            .int()
            .min(0)
            .max(315360000)
            .default(2592000)
            .describe(OIDC_AUTH.UPDATE.accessTokenMaxTTL),
          accessTokenNumUsesLimit: z.number().int().min(0).default(0).describe(OIDC_AUTH.UPDATE.accessTokenNumUsesLimit)
        })
        .partial()
        .extend({
          templateId: z.string().uuid().nullable().optional().describe(OIDC_AUTH.UPDATE.templateId)
        })
        .superRefine((data, ctx) => {
          if (data.templateId) {
            rejectTemplateManagedOidcFields(data, ctx);
          }
          if (data.accessTokenMaxTTL && data.accessTokenTTL ? data.accessTokenTTL > data.accessTokenMaxTTL : false) {
            ctx.addIssue({
              path: ["accessTokenTTL"],
              code: z.ZodIssueCode.custom,
              message: "Access Token TTL cannot be greater than Access Token Max TTL."
            });
          }
        }),
      response: {
        200: z.object({
          identityOidcAuth: IdentityOidcAuthResponseSchema
        })
      }
    },
    handler: async (req) => {
      const identityOidcAuth = await oidcAuthService.update({
        actor: req.actor,
        ...req.body,
        identityId: req.params.identityId
      });

      await auditLogRecorderService.record(req.actor, {
        event: { type: EventType.UPDATE_IDENTITY_OIDC_AUTH, metadata: configMetadata(identityOidcAuth) }
      });
      telemetry.record(req, {
        event: PostHogEventTypes.MachineIdentityAuthMethodUpdated,
        organizationId: identityOidcAuth.orgId,
        properties: { identityId: identityOidcAuth.identityId, orgId: identityOidcAuth.orgId, authMethod: AUTH_METHOD }
      });

      return { identityOidcAuth };
    }
  });

  server.route({
    method: "GET",
    url: "/oidc-auth/identities/:identityId",
    config: {
      rateLimit: readLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    schema: {
      hide: false,
      operationId: "getOidcAuth",
      tags: [ApiDocsTags.OidcAuth],
      description: "Retrieve OIDC Auth configuration on machine identity",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        identityId: z.string().describe(OIDC_AUTH.RETRIEVE.identityId)
      }),
      response: {
        200: z.object({
          identityOidcAuth: IdentityOidcAuthResponseSchema
        })
      }
    },
    handler: async (req) => {
      const identityOidcAuth = await oidcAuthService.get({
        identityId: req.params.identityId,
        actor: req.actor
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.GET_IDENTITY_OIDC_AUTH,
          metadata: {
            identityId: identityOidcAuth.identityId
          }
        }
      });

      return { identityOidcAuth };
    }
  });

  server.route({
    method: "DELETE",
    url: "/oidc-auth/identities/:identityId",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      hide: false,
      operationId: "deleteOidcAuth",
      tags: [ApiDocsTags.OidcAuth],
      description: "Delete OIDC Auth configuration on machine identity",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        identityId: z.string().describe(OIDC_AUTH.REVOKE.identityId)
      }),
      response: {
        200: z.object({
          identityOidcAuth: IdentityOidcAuthResponseSchema.omit({
            caCert: true
          })
        })
      }
    },
    handler: async (req) => {
      const identityOidcAuth = await oidcAuthService.revoke({
        actor: req.actor,
        identityId: req.params.identityId
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.REVOKE_IDENTITY_OIDC_AUTH,
          metadata: {
            identityId: identityOidcAuth.identityId
          }
        }
      });
      telemetry.record(req, {
        event: PostHogEventTypes.MachineIdentityAuthMethodRevoked,
        organizationId: identityOidcAuth.orgId,
        properties: { identityId: identityOidcAuth.identityId, orgId: identityOidcAuth.orgId, authMethod: AUTH_METHOD }
      });

      return { identityOidcAuth };
    }
  });
};
