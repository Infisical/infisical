import { z } from "zod";

import { TelemetryEventType } from "@app/domains/lib/telemetry";
import { EventType } from "@app/domains/platform/audit-log-core/ce/module";
import { ApiDocsTags, SamlSso } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { pick } from "@app/lib/fn";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";
import { SanitizedSamlConfigSchema } from "@app/server/routes/sanitizedSchema/directory-config";

import { SAML_CONFIG_AUDIT_FIELDS, SamlProviders } from "../models/sso-config-fields";
import { sanitizeSamlConfigAuditFields } from "../services/helpers/saml-config-audit";
import { TSamlConfigRouterDeps } from "./types";

const SamlMfaSignalAttributeSchema = z.string().trim().min(1).max(512).nullable().optional();
const SamlMfaValuesSchema = z.array(z.string().trim().min(1).max(512)).max(20).nullable().optional();

// Mounted at /api/v1/sso/saml, and at /api/v1/sso with isLegacyPath, which has no delete and no operationIds.
export const registerSamlConfigRouter = async (
  server: FastifyZodProvider,
  { samlService, auditLogRecorderService, telemetry, isLegacyPath = false }: TSamlConfigRouterDeps
) => {
  const describeRoute = (description: string) =>
    isLegacyPath ? `Deprecated: use /api/v1/sso/saml/config instead. ${description}` : description;

  server.route({
    method: "GET",
    url: "/config",
    config: {
      rateLimit: readLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    schema: {
      hide: false,
      tags: [ApiDocsTags.SamlSso],
      ...(isLegacyPath ? {} : { operationId: "getSamlConfig" }),
      description: describeRoute("Get SAML config"),
      security: [
        {
          bearerAuth: []
        }
      ],
      response: {
        200: z.object({
          id: z.string(),
          organization: z.string(),
          orgId: z.string(),
          authProvider: z.string(),
          isActive: z.boolean(),
          entryPoint: z.string(),
          issuer: z.string(),
          cert: z.string(),
          lastUsed: z.date().nullable().optional(),
          enableGroupSync: z.boolean().optional(),
          mfaSignalAttribute: z.string().nullable().optional(),
          mfaAuthnContexts: z.string().array().nullable().optional(),
          mfaAttributeValues: z.string().array().nullable().optional(),
          acsUrl: z.string().describe(SamlSso.CONFIG.acsUrl),
          spEntityId: z.string().describe(SamlSso.CONFIG.spEntityId)
        })
      }
    },
    handler: async (req) => samlService.getConfig(req.actor)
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
      tags: [ApiDocsTags.SamlSso],
      ...(isLegacyPath ? {} : { operationId: "createSamlConfig" }),
      description: describeRoute("Create SAML config"),
      security: [
        {
          bearerAuth: []
        }
      ],
      body: z.object({
        authProvider: z.nativeEnum(SamlProviders).describe(SamlSso.CREATE_CONFIG.authProvider),
        isActive: z.boolean().describe(SamlSso.CREATE_CONFIG.isActive),
        entryPoint: z.string().trim().describe(SamlSso.CREATE_CONFIG.entryPoint),
        issuer: z.string().trim().describe(SamlSso.CREATE_CONFIG.issuer),
        cert: z.string().trim().describe(SamlSso.CREATE_CONFIG.cert),
        enableGroupSync: z.boolean().optional().describe(SamlSso.CREATE_CONFIG.enableGroupSync),
        mfaSignalAttribute: SamlMfaSignalAttributeSchema.describe(SamlSso.CREATE_CONFIG.mfaSignalAttribute),
        mfaAuthnContexts: SamlMfaValuesSchema.describe(SamlSso.CREATE_CONFIG.mfaAuthnContexts),
        mfaAttributeValues: SamlMfaValuesSchema.describe(SamlSso.CREATE_CONFIG.mfaAttributeValues)
      }),
      response: {
        200: SanitizedSamlConfigSchema
      }
    },
    handler: async (req) => {
      const { cert, ...settings } = req.body;
      const samlCfg = await samlService.createConfig({ actor: req.actor, idpCert: cert, ...settings });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.CREATE_SAML_CONFIG,
          metadata: {
            samlConfigId: samlCfg.id,
            organizationName: samlCfg.organizationName,
            ...sanitizeSamlConfigAuditFields(pick(req.body, [...SAML_CONFIG_AUDIT_FIELDS]))
          }
        }
      });

      telemetry.record(req, {
        event: TelemetryEventType.SSOConfigured,
        organizationId: req.actor.orgId,
        properties: {
          provider: settings.authProvider,
          action: "create",
          orgId: req.actor.orgId
        }
      });

      return samlCfg;
    }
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
      tags: [ApiDocsTags.SamlSso],
      ...(isLegacyPath ? {} : { operationId: "updateSamlConfig" }),
      description: describeRoute("Update SAML config"),
      security: [
        {
          bearerAuth: []
        }
      ],
      body: z
        .object({
          authProvider: z.nativeEnum(SamlProviders).describe(SamlSso.UPDATE_CONFIG.authProvider),
          isActive: z.boolean().describe(SamlSso.UPDATE_CONFIG.isActive),
          entryPoint: z.string().trim().describe(SamlSso.UPDATE_CONFIG.entryPoint),
          issuer: z.string().trim().describe(SamlSso.UPDATE_CONFIG.issuer),
          cert: z.string().trim().describe(SamlSso.UPDATE_CONFIG.cert),
          enableGroupSync: z.boolean().optional().describe(SamlSso.UPDATE_CONFIG.enableGroupSync),
          mfaSignalAttribute: SamlMfaSignalAttributeSchema.describe(SamlSso.UPDATE_CONFIG.mfaSignalAttribute),
          mfaAuthnContexts: SamlMfaValuesSchema.describe(SamlSso.UPDATE_CONFIG.mfaAuthnContexts),
          mfaAttributeValues: SamlMfaValuesSchema.describe(SamlSso.UPDATE_CONFIG.mfaAttributeValues)
        })
        .partial(),
      response: {
        200: SanitizedSamlConfigSchema
      }
    },
    handler: async (req) => {
      const { cert, ...settings } = req.body;
      const samlCfg = await samlService.updateConfig({ actor: req.actor, idpCert: cert, ...settings });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.UPDATE_SAML_CONFIG,
          metadata: {
            samlConfigId: samlCfg.id,
            organizationName: samlCfg.organizationName,
            ...sanitizeSamlConfigAuditFields(pick(req.body, [...SAML_CONFIG_AUDIT_FIELDS])),
            enableGroupSync: samlCfg.enableGroupSync,
            certUpdated: cert !== undefined,
            ssoEnforcementDisabled: samlCfg.ssoEnforcementDisabled
          }
        }
      });

      telemetry.record(req, {
        event: TelemetryEventType.SSOConfigured,
        organizationId: req.actor.orgId,
        properties: {
          provider: settings.authProvider ?? "saml",
          action: "update",
          orgId: req.actor.orgId
        }
      });

      return samlCfg;
    }
  });

  if (!isLegacyPath) {
    server.route({
      method: "DELETE",
      url: "/config",
      config: {
        rateLimit: writeLimit
      },
      onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
      schema: {
        hide: false,
        tags: [ApiDocsTags.SamlSso],
        operationId: "deleteSamlConfig",
        description: "Delete SAML config",
        security: [
          {
            bearerAuth: []
          }
        ],
        response: {
          200: SanitizedSamlConfigSchema
        }
      },
      handler: async (req) => {
        const samlCfg = await samlService.deleteConfig(req.actor);

        await auditLogRecorderService.record(req.actor, {
          event: {
            type: EventType.DELETE_SAML_CONFIG,
            metadata: {
              samlConfigId: samlCfg.id,
              organizationName: samlCfg.organizationName
            }
          }
        });

        return samlCfg;
      }
    });
  }
};
