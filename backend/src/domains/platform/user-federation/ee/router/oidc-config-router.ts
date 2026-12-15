import { z } from "zod";

import { OidcConfigsSchema } from "@app/db/schemas";
import { PostHogEventTypes } from "@app/domains/lib/telemetry";
import { EventType } from "@app/domains/platform/audit-log/ce/module";
import { ApiDocsTags, OidcSSo } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { pick } from "@app/lib/fn";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import {
  OIDC_CONFIG_AUDIT_FIELDS,
  OIDCConfigurationType,
  OIDCJWTSignatureAlgorithm
} from "../models/sso-config-fields";
import { sanitizeOidcConfigAuditUrls } from "../services/helpers/oidc-config-audit";
import { TOidcConfigRouterDeps } from "./types";

const SanitizedOidcConfigSchema = OidcConfigsSchema.pick({
  id: true,
  issuer: true,
  authorizationEndpoint: true,
  configurationType: true,
  discoveryURL: true,
  jwksUri: true,
  tokenEndpoint: true,
  userinfoEndpoint: true,
  orgId: true,
  isActive: true,
  allowedEmailDomains: true,
  manageGroupMemberships: true,
  jwtSignatureAlgorithm: true,
  mfaClaimName: true,
  mfaAmrValues: true,
  trustAssertedEmails: true,
  groupsClaimName: true,
  additionalScopes: true
});

const OidcMfaAmrValuesSchema = z.array(z.string().trim().min(1).max(64)).max(20).nullable().optional();
const OidcMfaClaimNameSchema = z.string().trim().min(1).max(128).optional();
const OidcGroupsClaimNameSchema = z.string().trim().min(1).max(128).optional();
// RFC 6749 section 3.3: a scope token is printable ASCII without spaces, double quotes or backslashes.
const OidcAdditionalScopesSchema = z
  .array(
    z
      .string()
      .trim()
      .min(1)
      .max(128)
      .regex(/^[\x21\x23-\x5B\x5D-\x7E]+$/, "A scope can't contain spaces, double quotes or backslashes")
  )
  .max(20)
  .nullable()
  .optional();

// Mounted at /api/v1/sso/oidc, beside the OIDC sign-in routes.
export const registerOidcConfigRouter = async (
  server: FastifyZodProvider,
  { oidcService, auditLogRecorderService, telemetry }: TOidcConfigRouterDeps
) => {
  server.route({
    url: "/config",
    method: "GET",
    config: {
      rateLimit: readLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      hide: false,
      operationId: "getOidcConfig",
      tags: [ApiDocsTags.OidcSso],
      description: "Get OIDC config",
      security: [
        {
          bearerAuth: []
        }
      ],
      response: {
        200: SanitizedOidcConfigSchema.pick({
          id: true,
          issuer: true,
          authorizationEndpoint: true,
          jwksUri: true,
          tokenEndpoint: true,
          userinfoEndpoint: true,
          configurationType: true,
          discoveryURL: true,
          isActive: true,
          orgId: true,
          allowedEmailDomains: true,
          manageGroupMemberships: true,
          jwtSignatureAlgorithm: true,
          mfaClaimName: true,
          mfaAmrValues: true,
          trustAssertedEmails: true,
          groupsClaimName: true,
          additionalScopes: true
        }).extend({
          clientId: z.string(),
          clientSecret: z.string()
        })
      }
    },
    handler: async (req) => oidcService.getConfig(req.actor)
  });

  server.route({
    method: "PATCH",
    url: "/config",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      hide: false,
      operationId: "updateOidcConfig",
      tags: [ApiDocsTags.OidcSso],
      description: "Update OIDC config",
      security: [
        {
          bearerAuth: []
        }
      ],
      body: z
        .object({
          allowedEmailDomains: z
            .string()
            .trim()
            .optional()
            .default("")
            .transform((data) => {
              if (data === "") return "";
              // Trim each ID and join with ', ' to ensure formatting
              return data
                .split(",")
                .map((id) => id.trim())
                .join(", ");
            })
            .describe(OidcSSo.UPDATE_CONFIG.allowedEmailDomains),
          discoveryURL: z.string().trim().describe(OidcSSo.UPDATE_CONFIG.discoveryURL),
          configurationType: z.nativeEnum(OIDCConfigurationType).describe(OidcSSo.UPDATE_CONFIG.configurationType),
          issuer: z.string().trim().describe(OidcSSo.UPDATE_CONFIG.issuer),
          authorizationEndpoint: z.string().trim().describe(OidcSSo.UPDATE_CONFIG.authorizationEndpoint),
          jwksUri: z.string().trim().describe(OidcSSo.UPDATE_CONFIG.jwksUri),
          tokenEndpoint: z.string().trim().describe(OidcSSo.UPDATE_CONFIG.tokenEndpoint),
          userinfoEndpoint: z.string().trim().describe(OidcSSo.UPDATE_CONFIG.userinfoEndpoint),
          clientId: z.string().trim().describe(OidcSSo.UPDATE_CONFIG.clientId),
          clientSecret: z.string().trim().describe(OidcSSo.UPDATE_CONFIG.clientSecret),
          isActive: z.boolean().describe(OidcSSo.UPDATE_CONFIG.isActive),
          mfaClaimName: OidcMfaClaimNameSchema.describe(OidcSSo.UPDATE_CONFIG.mfaClaimName),
          mfaAmrValues: OidcMfaAmrValuesSchema.describe(OidcSSo.UPDATE_CONFIG.mfaAmrValues),
          manageGroupMemberships: z.boolean().optional().describe(OidcSSo.UPDATE_CONFIG.manageGroupMemberships),
          trustAssertedEmails: z.boolean().optional().describe(OidcSSo.UPDATE_CONFIG.trustAssertedEmails),
          groupsClaimName: OidcGroupsClaimNameSchema.describe(OidcSSo.UPDATE_CONFIG.groupsClaimName),
          additionalScopes: OidcAdditionalScopesSchema.describe(OidcSSo.UPDATE_CONFIG.additionalScopes),
          jwtSignatureAlgorithm: z
            .nativeEnum(OIDCJWTSignatureAlgorithm)
            .optional()
            .describe(OidcSSo.UPDATE_CONFIG.jwtSignatureAlgorithm)
        })
        .partial(),
      response: {
        200: SanitizedOidcConfigSchema.pick({
          id: true,
          issuer: true,
          authorizationEndpoint: true,
          configurationType: true,
          discoveryURL: true,
          jwksUri: true,
          tokenEndpoint: true,
          userinfoEndpoint: true,
          orgId: true,
          allowedEmailDomains: true,
          isActive: true,
          manageGroupMemberships: true,
          jwtSignatureAlgorithm: true,
          mfaClaimName: true,
          mfaAmrValues: true,
          trustAssertedEmails: true,
          groupsClaimName: true,
          additionalScopes: true
        })
      }
    },
    handler: async (req) => {
      const oidc = await oidcService.updateConfig({ actor: req.actor, ...req.body });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.UPDATE_OIDC_CONFIG,
          metadata: {
            oidcConfigId: oidc.id,
            organizationName: oidc.organizationName,
            ...sanitizeOidcConfigAuditUrls(pick(req.body, [...OIDC_CONFIG_AUDIT_FIELDS])),
            clientCredentialsUpdated: req.body.clientId !== undefined || req.body.clientSecret !== undefined,
            ssoEnforcementDisabled: oidc.ssoEnforcementDisabled
          }
        }
      });

      telemetry.record(req, {
        event: PostHogEventTypes.SSOConfigured,
        organizationId: req.actor.orgId,
        properties: {
          provider: "oidc",
          action: "update",
          orgId: req.actor.orgId
        }
      });

      return oidc;
    }
  });

  server.route({
    method: "POST",
    url: "/config",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      hide: false,
      operationId: "createOidcConfig",
      tags: [ApiDocsTags.OidcSso],
      description: "Create OIDC config",
      security: [
        {
          bearerAuth: []
        }
      ],
      body: z
        .object({
          allowedEmailDomains: z
            .string()
            .trim()
            .optional()
            .default("")
            .transform((data) => {
              if (data === "") return "";
              // Trim each ID and join with ', ' to ensure formatting
              return data
                .split(",")
                .map((id) => id.trim())
                .join(", ");
            })
            .describe(OidcSSo.CREATE_CONFIG.allowedEmailDomains),
          configurationType: z.nativeEnum(OIDCConfigurationType).describe(OidcSSo.CREATE_CONFIG.configurationType),
          issuer: z.string().trim().optional().default("").describe(OidcSSo.CREATE_CONFIG.issuer),
          discoveryURL: z.string().trim().optional().default("").describe(OidcSSo.CREATE_CONFIG.discoveryURL),
          authorizationEndpoint: z
            .string()
            .trim()
            .optional()
            .default("")
            .describe(OidcSSo.CREATE_CONFIG.authorizationEndpoint),
          jwksUri: z.string().trim().optional().default("").describe(OidcSSo.CREATE_CONFIG.jwksUri),
          tokenEndpoint: z.string().trim().optional().default("").describe(OidcSSo.CREATE_CONFIG.tokenEndpoint),
          userinfoEndpoint: z.string().trim().optional().default("").describe(OidcSSo.CREATE_CONFIG.userinfoEndpoint),
          clientId: z.string().trim().describe(OidcSSo.CREATE_CONFIG.clientId),
          clientSecret: z.string().trim().describe(OidcSSo.CREATE_CONFIG.clientSecret),
          isActive: z.boolean().describe(OidcSSo.CREATE_CONFIG.isActive),
          mfaClaimName: OidcMfaClaimNameSchema.describe(OidcSSo.CREATE_CONFIG.mfaClaimName),
          mfaAmrValues: OidcMfaAmrValuesSchema.describe(OidcSSo.CREATE_CONFIG.mfaAmrValues),
          manageGroupMemberships: z
            .boolean()
            .optional()
            .default(false)
            .describe(OidcSSo.CREATE_CONFIG.manageGroupMemberships),
          trustAssertedEmails: z
            .boolean()
            .optional()
            .default(false)
            .describe(OidcSSo.CREATE_CONFIG.trustAssertedEmails),
          groupsClaimName: OidcGroupsClaimNameSchema.describe(OidcSSo.CREATE_CONFIG.groupsClaimName),
          additionalScopes: OidcAdditionalScopesSchema.describe(OidcSSo.CREATE_CONFIG.additionalScopes),
          jwtSignatureAlgorithm: z
            .nativeEnum(OIDCJWTSignatureAlgorithm)
            .optional()
            .default(OIDCJWTSignatureAlgorithm.RS256)
            .describe(OidcSSo.CREATE_CONFIG.jwtSignatureAlgorithm)
        })
        .superRefine((data, ctx) => {
          if (data.configurationType === OIDCConfigurationType.CUSTOM) {
            if (!data.issuer) {
              ctx.addIssue({
                path: ["issuer"],
                message: "Issuer is required",
                code: z.ZodIssueCode.custom
              });
            }
            if (!data.authorizationEndpoint) {
              ctx.addIssue({
                path: ["authorizationEndpoint"],
                message: "Authorization endpoint is required",
                code: z.ZodIssueCode.custom
              });
            }
            if (!data.jwksUri) {
              ctx.addIssue({
                path: ["jwksUri"],
                message: "JWKS URI is required",
                code: z.ZodIssueCode.custom
              });
            }
            if (!data.tokenEndpoint) {
              ctx.addIssue({
                path: ["tokenEndpoint"],
                message: "Token endpoint is required",
                code: z.ZodIssueCode.custom
              });
            }
            if (!data.userinfoEndpoint) {
              ctx.addIssue({
                path: ["userinfoEndpoint"],
                message: "Userinfo endpoint is required",
                code: z.ZodIssueCode.custom
              });
            }
          } else {
            // eslint-disable-next-line no-lonely-if
            if (!data.discoveryURL) {
              ctx.addIssue({
                path: ["discoveryURL"],
                message: "Discovery URL is required",
                code: z.ZodIssueCode.custom
              });
            }
          }
        }),
      response: {
        200: SanitizedOidcConfigSchema
      }
    },

    handler: async (req) => {
      const oidc = await oidcService.createConfig({ actor: req.actor, ...req.body });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.CREATE_OIDC_CONFIG,
          metadata: {
            oidcConfigId: oidc.id,
            organizationName: oidc.organizationName,
            ...sanitizeOidcConfigAuditUrls(pick(oidc, [...OIDC_CONFIG_AUDIT_FIELDS]))
          }
        }
      });

      telemetry.record(req, {
        event: PostHogEventTypes.SSOConfigured,
        organizationId: req.actor.orgId,
        properties: {
          provider: "oidc",
          action: "create",
          orgId: req.actor.orgId
        }
      });

      return oidc;
    }
  });

  server.route({
    method: "DELETE",
    url: "/config",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      hide: false,
      operationId: "deleteOidcConfig",
      tags: [ApiDocsTags.OidcSso],
      description: "Delete OIDC config",
      security: [
        {
          bearerAuth: []
        }
      ],
      response: {
        200: SanitizedOidcConfigSchema
      }
    },
    handler: async (req) => {
      const oidc = await oidcService.deleteConfig(req.actor);

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.DELETE_OIDC_CONFIG,
          metadata: {
            oidcConfigId: oidc.id,
            organizationName: oidc.organizationName
          }
        }
      });

      return oidc;
    }
  });
};
