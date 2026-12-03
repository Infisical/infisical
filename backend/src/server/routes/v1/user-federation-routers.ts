import {
  registerGithubOrgSyncConfigRouter,
  registerLdapConfigRouter,
  registerOidcConfigRouter,
  registerSamlConfigRouter,
  registerScimTokenRouter,
  TDomains
} from "@app/domains/domains";
import {
  registerExternalGroupRoleMappingRouter,
  registerOrgSsoSettingsRouter
} from "@app/domains/platform/user-federation/ce/module";
import { domainTelemetryRecorder } from "@app/server/lib/telemetry";

// Mounts User Federation's routers under /api/v1, recording audit logs through the Audit Log domain and sending telemetry through the legacy telemetry service.
export const registerUserFederationRouters = async (server: FastifyZodProvider, domains: TDomains) => {
  const { auditLogRecorderService } = domains.auditLog;
  const telemetry = domainTelemetryRecorder(() => server.services.telemetry);
  const { samlService, oidcService, ldapService, scimService, githubOrgSyncService } = domains.userFederationEe;

  await server.register(registerOrgSsoSettingsRouter, {
    prefix: "/organization",
    orgSsoSettingsService: domains.userFederation.orgSsoSettingsService,
    auditLogRecorderService
  });
  await server.register(registerExternalGroupRoleMappingRouter, {
    prefix: "/scim/group-org-role-mappings",
    externalGroupRoleMappingsService: domains.userFederation.externalGroupRoleMappingsService,
    auditLogRecorderService
  });

  // The legacy SSO routers keep the sign-in routes under the same prefixes.
  await server.register(registerSamlConfigRouter, {
    prefix: "/sso/saml",
    samlService,
    auditLogRecorderService,
    telemetry
  });
  await server.register(registerSamlConfigRouter, {
    prefix: "/sso",
    samlService,
    auditLogRecorderService,
    telemetry,
    isLegacyPath: true
  });
  await server.register(registerOidcConfigRouter, {
    prefix: "/sso/oidc",
    oidcService,
    auditLogRecorderService,
    telemetry
  });
  await server.register(registerLdapConfigRouter, {
    prefix: "/sso/ldap",
    ldapService,
    auditLogRecorderService,
    telemetry
  });
  await server.register(registerLdapConfigRouter, {
    prefix: "/ldap",
    ldapService,
    auditLogRecorderService,
    telemetry,
    isLegacyPath: true
  });
  await server.register(registerScimTokenRouter, { prefix: "/scim", scimService });
  await server.register(registerGithubOrgSyncConfigRouter, {
    prefix: "/github-org-sync-config",
    githubOrgSyncService,
    telemetry
  });
};
