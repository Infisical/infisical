import {
  registerGithubOrgSyncConfigRouter,
  registerLdapConfigRouter,
  registerLdapSignInRouter,
  registerOidcConfigRouter,
  registerOidcSignInRouter,
  registerSamlConfigRouter,
  registerSamlSignInRouter,
  registerScimRouter,
  registerScimTokenRouter,
  TDomains,
  TSsoSignUpTelemetry
} from "@app/domains/domains";
import {
  registerExternalGroupRoleMappingRouter,
  registerOrgSsoSettingsRouter,
  registerSocialSignInRouter
} from "@app/domains/platform/user-federation/ce/module";
import { domainTelemetryRecorder } from "@app/server/lib/telemetry";
import { PostHogEventTypes } from "@app/services/telemetry/telemetry-types";

// Audit logs go through the Audit Log domain, telemetry through the legacy telemetry service.
export const registerUserFederationRouters = async (server: FastifyZodProvider, domains: TDomains) => {
  const { auditLogRecorderService } = domains.auditLog;
  const telemetry = domainTelemetryRecorder(() => server.services.telemetry);
  const { samlService, oidcService, ldapService, scimService, githubOrgSyncService } = domains.userFederationEe;
  // Read per call: routes register before the services exist when the OpenAPI spec is generated.
  const actorContextService = {
    forPrincipal: (input: Parameters<typeof server.services.actorContextService.forPrincipal>[0]) =>
      server.services.actorContextService.forPrincipal(input),
    system: (input: Parameters<typeof server.services.actorContextService.system>[0]) =>
      server.services.actorContextService.system(input)
  };

  const signUpTelemetry: TSsoSignUpTelemetry = {
    recordSignUp: ({ distinctId, orgId, username, email, signupMethod }) => {
      void server.services.telemetry.sendPostHogEvents({
        event: PostHogEventTypes.UserSignedUp,
        distinctId,
        organizationId: orgId,
        properties: { username, email, signupMethod }
      });
    }
  };

  await server.register(registerSocialSignInRouter, {
    prefix: "/sso",
    socialSignInService: domains.userFederation.socialSignInService,
    // The social router loads its OAuth strategies while registering, which the OpenAPI spec generator stubs on
    // server.services, so this is read per call too.
    instanceConfigService: {
      getOverridableEnv: () => server.services.instanceConfigService.getOverridableEnv(),
      getSettings: () => server.services.instanceConfigService.getSettings()
    },
    organizationsService: domains.organizations.organizationsService,
    ssoMethodDirectory: domains.userFederationEe.ssoMethodService,
    auditLogRecorderService,
    actorContextService,
    telemetry: {
      identifyUser: (...args) => server.services.telemetry.identifyUser(...args),
      sendLoopsEvent: (...args) => server.services.telemetry.sendLoopsEvent(...args),
      sendHubSpotSignupEvent: (...args) => server.services.telemetry.sendHubSpotSignupEvent(...args),
      sendPostHogEvents: (...args) => server.services.telemetry.sendPostHogEvents(...args),
      isHubSpotSignupAttributionEnabled: () => server.services.telemetry.isHubSpotSignupAttributionEnabled()
    }
  });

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

  await server.register(registerSamlSignInRouter, {
    prefix: "/sso",
    samlSignInService: domains.userFederationEe.samlSignInService,
    auditLogRecorderService,
    actorContextService,
    signUpTelemetry
  });
  await server.register(registerOidcSignInRouter, {
    prefix: "/sso/oidc",
    oidcSignInService: domains.userFederationEe.oidcSignInService,
    auditLogRecorderService,
    actorContextService,
    signUpTelemetry
  });

  await server.register(registerLdapSignInRouter, {
    prefix: "/sso/ldap",
    ldapSignInService: domains.userFederationEe.ldapSignInService,
    auditLogRecorderService,
    actorContextService,
    signUpTelemetry
  });
  await server.register(registerLdapSignInRouter, {
    prefix: "/ldap",
    ldapSignInService: domains.userFederationEe.ldapSignInService,
    auditLogRecorderService,
    actorContextService,
    signUpTelemetry,
    isLegacyPath: true
  });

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
  await server.register(registerScimRouter, {
    prefix: "/scim",
    scimUserService: domains.userFederationEe.scimUserService,
    scimGroupService: domains.userFederationEe.scimGroupService,
    signUpTelemetry
  });
  await server.register(registerGithubOrgSyncConfigRouter, {
    prefix: "/github-org-sync-config",
    githubOrgSyncService,
    auditLogRecorderService,
    telemetry
  });
};
