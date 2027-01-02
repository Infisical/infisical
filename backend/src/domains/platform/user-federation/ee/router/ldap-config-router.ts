import { z } from "zod";

import { LdapGroupMapsSchema } from "@app/db/schemas";
import { TelemetryEventType } from "@app/domains/lib/telemetry";
import { EventType } from "@app/domains/platform/audit-log-core/ce/module";
import { ApiDocsTags, LdapSso } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { pick } from "@app/lib/fn";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";
import { SanitizedLdapConfigSchema } from "@app/server/routes/sanitizedSchema/directory-config";

import { LDAP_CONFIG_AUDIT_FIELDS } from "../models/sso-config-fields";
import { sanitizeLdapConfigAuditFields } from "../services/helpers/ldap-config-audit";
import { TLdapConfigRouterDeps } from "./types";

// Mounted at /api/v1/sso/ldap, and at /api/v1/ldap with isLegacyPath, which has no delete and no operationIds.
export const registerLdapConfigRouter = async (
  server: FastifyZodProvider,
  { ldapService, auditLogRecorderService, telemetry, isLegacyPath = false }: TLdapConfigRouterDeps
) => {
  const describeRoute = (description: string) =>
    isLegacyPath ? `Deprecated: use /api/v1/sso/ldap/config instead. ${description}` : description;

  server.route({
    method: "GET",
    url: "/config",
    config: {
      rateLimit: readLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      ...(isLegacyPath ? {} : { operationId: "getLdapConfig" }),
      hide: false,
      tags: [ApiDocsTags.LdapSso],
      description: describeRoute("Get LDAP config"),
      security: [
        {
          bearerAuth: []
        }
      ],
      response: {
        200: z.object({
          id: z.string(),
          orgId: z.string(),
          organization: z.string(),
          isActive: z.boolean(),
          url: z.string(),
          bindDN: z.string(),
          bindPass: z.string(),
          uniqueUserAttribute: z.string(),
          searchBase: z.string(),
          searchFilter: z.string(),
          groupSearchBase: z.string(),
          groupSearchFilter: z.string(),
          caCert: z.string(),
          clientCertificate: z.string(),
          hasClientKeyCertificate: z.boolean()
        })
      }
    },
    handler: async (req) => ldapService.getConfig(req.actor)
  });

  server.route({
    method: "POST",
    url: "/config",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      ...(isLegacyPath ? {} : { operationId: "createLdapConfig" }),
      hide: false,
      tags: [ApiDocsTags.LdapSso],
      description: describeRoute("Create LDAP config"),
      security: [
        {
          bearerAuth: []
        }
      ],
      body: z.object({
        isActive: z.boolean().describe(LdapSso.CREATE_CONFIG.isActive),
        url: z.string().trim().max(255).describe(LdapSso.CREATE_CONFIG.url),
        bindDN: z.string().trim().max(1024).describe(LdapSso.CREATE_CONFIG.bindDN),
        bindPass: z.string().trim().max(1024).describe(LdapSso.CREATE_CONFIG.bindPass),
        uniqueUserAttribute: z
          .string()
          .trim()
          .max(255)
          .default("uidNumber")
          .describe(LdapSso.CREATE_CONFIG.uniqueUserAttribute),
        searchBase: z.string().trim().max(255).describe(LdapSso.CREATE_CONFIG.searchBase),
        searchFilter: z
          .string()
          .trim()
          .max(255)
          .default("(uid={{username}})")
          .describe(LdapSso.CREATE_CONFIG.searchFilter),
        groupSearchBase: z.string().trim().max(255).describe(LdapSso.CREATE_CONFIG.groupSearchBase),
        groupSearchFilter: z
          .string()
          .trim()
          .max(255)
          .default("(|(memberUid={{.Username}})(member={{.UserDN}})(uniqueMember={{.UserDN}}))")
          .describe(LdapSso.CREATE_CONFIG.groupSearchFilter),
        caCert: z.string().trim().max(65536).default("").describe(LdapSso.CREATE_CONFIG.caCert),
        clientCertificate: z.string().trim().max(65536).default("").describe(LdapSso.CREATE_CONFIG.clientCertificate),
        clientKeyCertificate: z
          .string()
          .trim()
          .max(65536)
          .default("")
          .describe(LdapSso.CREATE_CONFIG.clientKeyCertificate)
      }),
      response: {
        200: SanitizedLdapConfigSchema
      }
    },
    handler: async (req) => {
      const ldap = await ldapService.createConfig({ actor: req.actor, ...req.body });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.CREATE_LDAP_CONFIG,
          metadata: {
            ldapConfigId: ldap.id,
            organizationName: ldap.organizationName,
            ...sanitizeLdapConfigAuditFields(pick(req.body, [...LDAP_CONFIG_AUDIT_FIELDS]))
          }
        }
      });

      telemetry.record(req, {
        event: TelemetryEventType.SSOConfigured,
        organizationId: req.actor.orgId,
        properties: {
          provider: "ldap",
          action: "create",
          orgId: req.actor.orgId
        }
      });

      return ldap;
    }
  });

  server.route({
    url: "/config",
    method: "PATCH",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      ...(isLegacyPath ? {} : { operationId: "updateLdapConfig" }),
      hide: false,
      tags: [ApiDocsTags.LdapSso],
      description: describeRoute("Update LDAP config"),
      security: [
        {
          bearerAuth: []
        }
      ],
      body: z
        .object({
          isActive: z.boolean().describe(LdapSso.UPDATE_CONFIG.isActive),
          url: z.string().trim().max(255).describe(LdapSso.UPDATE_CONFIG.url),
          bindDN: z.string().trim().max(1024).describe(LdapSso.UPDATE_CONFIG.bindDN),
          bindPass: z.string().trim().max(1024).describe(LdapSso.UPDATE_CONFIG.bindPass),
          uniqueUserAttribute: z.string().trim().max(255).describe(LdapSso.UPDATE_CONFIG.uniqueUserAttribute),
          searchBase: z.string().trim().max(255).describe(LdapSso.UPDATE_CONFIG.searchBase),
          searchFilter: z.string().trim().max(255).describe(LdapSso.UPDATE_CONFIG.searchFilter),
          groupSearchBase: z.string().trim().max(255).describe(LdapSso.UPDATE_CONFIG.groupSearchBase),
          groupSearchFilter: z.string().trim().max(255).describe(LdapSso.UPDATE_CONFIG.groupSearchFilter),
          caCert: z.string().trim().max(65536).describe(LdapSso.UPDATE_CONFIG.caCert),
          clientCertificate: z.string().trim().max(65536).describe(LdapSso.UPDATE_CONFIG.clientCertificate),
          clientKeyCertificate: z.string().trim().max(65536).describe(LdapSso.UPDATE_CONFIG.clientKeyCertificate)
        })
        .partial(),
      response: {
        200: SanitizedLdapConfigSchema
      }
    },
    handler: async (req) => {
      const ldap = await ldapService.updateConfig({ actor: req.actor, ...req.body });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.UPDATE_LDAP_CONFIG,
          metadata: {
            ldapConfigId: ldap.id,
            organizationName: ldap.organizationName,
            ...sanitizeLdapConfigAuditFields(pick(req.body, [...LDAP_CONFIG_AUDIT_FIELDS])),
            bindPassUpdated: req.body.bindPass !== undefined,
            caCertUpdated: req.body.caCert !== undefined,
            clientCertificateUpdated:
              req.body.clientCertificate !== undefined || req.body.clientKeyCertificate !== undefined,
            ssoEnforcementDisabled: ldap.ssoEnforcementDisabled
          }
        }
      });

      telemetry.record(req, {
        event: TelemetryEventType.SSOConfigured,
        organizationId: req.actor.orgId,
        properties: {
          provider: "ldap",
          action: "update",
          orgId: req.actor.orgId
        }
      });

      return ldap;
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
        operationId: "deleteLdapConfig",
        hide: false,
        tags: [ApiDocsTags.LdapSso],
        description: "Delete LDAP config",
        security: [
          {
            bearerAuth: []
          }
        ],
        response: {
          200: SanitizedLdapConfigSchema
        }
      },
      handler: async (req) => {
        const ldap = await ldapService.deleteConfig(req.actor);

        await auditLogRecorderService.record(req.actor, {
          event: {
            type: EventType.DELETE_LDAP_CONFIG,
            metadata: {
              ldapConfigId: ldap.id,
              organizationName: ldap.organizationName
            }
          }
        });

        return ldap;
      }
    });
  }

  server.route({
    method: "GET",
    url: "/config/:configId/group-maps",
    config: {
      rateLimit: readLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    schema: {
      ...(isLegacyPath ? {} : { operationId: "listLdapGroupMaps" }),
      hide: false,
      tags: [ApiDocsTags.LdapSso],
      security: [
        {
          bearerAuth: []
        }
      ],
      description: describeRoute("List LDAP group mappings"),
      params: z.object({
        configId: z.string().uuid().describe(LdapSso.GROUP_MAP.configId)
      }),
      response: {
        200: z.array(
          z.object({
            id: z.string().describe(LdapSso.GROUP_MAP.groupMapId),
            ldapConfigId: z.string().describe(LdapSso.GROUP_MAP.ldapConfigId),
            ldapGroupCN: z.string().describe(LdapSso.GROUP_MAP.ldapGroupCN),
            group: z
              .object({
                id: z.string(),
                name: z.string(),
                slug: z.string()
              })
              .describe(LdapSso.GROUP_MAP.group)
          })
        )
      }
    },
    handler: async (req) => ldapService.listGroupMaps({ actor: req.actor, ldapConfigId: req.params.configId })
  });

  server.route({
    method: "POST",
    url: "/config/:configId/group-maps",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      ...(isLegacyPath ? {} : { operationId: "createLdapGroupMap" }),
      hide: false,
      tags: [ApiDocsTags.LdapSso],
      security: [
        {
          bearerAuth: []
        }
      ],
      description: describeRoute("Create LDAP group mapping"),
      params: z.object({
        configId: z.string().uuid().describe(LdapSso.GROUP_MAP.configId)
      }),
      body: z.object({
        ldapGroupCN: z.string().trim().min(1).max(255).describe(LdapSso.GROUP_MAP.ldapGroupCN),
        groupSlug: z.string().trim().min(1).max(255).describe(LdapSso.GROUP_MAP.groupSlug)
      }),
      response: {
        200: LdapGroupMapsSchema
      }
    },
    handler: async (req) => {
      const ldapGroupMap = await ldapService.createGroupMap({
        actor: req.actor,
        ldapConfigId: req.params.configId,
        ...req.body
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.CREATE_LDAP_GROUP_MAP,
          metadata: {
            ldapConfigId: ldapGroupMap.ldapConfigId,
            organizationName: ldapGroupMap.organizationName,
            ldapGroupMapId: ldapGroupMap.id,
            ldapGroupCN: ldapGroupMap.ldapGroupCN,
            groupSlug: ldapGroupMap.groupSlug
          }
        }
      });

      return ldapGroupMap;
    }
  });

  server.route({
    method: "DELETE",
    url: "/config/:configId/group-maps/:groupMapId",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      ...(isLegacyPath ? {} : { operationId: "deleteLdapGroupMap" }),
      hide: false,
      tags: [ApiDocsTags.LdapSso],
      security: [
        {
          bearerAuth: []
        }
      ],
      description: describeRoute("Delete LDAP group mapping"),
      params: z.object({
        configId: z.string().uuid().describe(LdapSso.GROUP_MAP.configId),
        groupMapId: z.string().uuid().describe(LdapSso.GROUP_MAP.groupMapId)
      }),
      response: {
        200: LdapGroupMapsSchema
      }
    },
    handler: async (req) => {
      const ldapGroupMap = await ldapService.deleteGroupMap({
        actor: req.actor,
        ldapConfigId: req.params.configId,
        ldapGroupMapId: req.params.groupMapId
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.DELETE_LDAP_GROUP_MAP,
          metadata: {
            ldapConfigId: ldapGroupMap.ldapConfigId,
            organizationName: ldapGroupMap.organizationName,
            ldapGroupMapId: ldapGroupMap.id,
            ldapGroupCN: ldapGroupMap.ldapGroupCN,
            groupSlug: ldapGroupMap.groupSlug
          }
        }
      });

      return ldapGroupMap;
    }
  });

  server.route({
    method: "POST",
    url: "/config/test-connection",
    config: {
      rateLimit: readLimit
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    schema: {
      ...(isLegacyPath ? {} : { operationId: "testLdapConnection" }),
      body: z.object({
        url: z.string().trim().max(255),
        bindDN: z.string().trim().max(1024),
        bindPass: z.string().trim().max(1024),
        caCert: z.string().trim().max(65536),
        clientCertificate: z.string().trim().max(65536).default(""),
        clientKeyCertificate: z.string().trim().max(65536).default("")
      }),
      response: {
        200: z.boolean()
      }
    },
    handler: async (req) => ldapService.testConnection({ actor: req.actor, ...req.body })
  });
};
