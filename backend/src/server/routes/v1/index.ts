import type { TDomains } from "@app/domains/domains";
import { registerOrgAiConfigRouter } from "@app/domains/platform/ai/ce/module";
import {
  APP_CONNECTION_REGISTER_ROUTER_MAP,
  registerAppConnectionRouter,
  registerGitHubAppRouter
} from "@app/domains/platform/app-connections/ce/module";
import {
  registerInstanceCacheRouter,
  registerInstanceEmailDomainRouter,
  registerInstanceEncryptionRouter,
  registerInstanceIdentityRouter,
  registerInstanceOperationsRouter,
  registerInstanceOrganizationRouter,
  registerInstanceSettingsRouter
} from "@app/domains/platform/instance-management/ce/module";
import {
  registerAliCloudAuthRouter,
  registerAwsAuthRouter,
  registerAzureAuthRouter,
  registerGcpAuthRouter,
  registerIdentityAccessTokenRouter,
  registerIdentityRouter as registerDomainIdentityRouter,
  registerOciAuthRouter,
  registerJwtAuthRouter,
  registerKubernetesAuthRouter,
  registerOidcAuthRouter,
  registerOrgIdentityRouter,
  registerProjectIdentityRouter,
  registerSpiffeAuthRouter,
  registerLdapAuthRouter,
  registerTlsCertAuthRouter,
  registerTokenAuthRouter,
  registerUniversalAuthRouter
} from "@app/domains/platform/machine-identities/ce/module";
import { registerMcpConnectionRouter, registerOauthRouter } from "@app/domains/platform/oauth-server/ce/module";
import {
  registerIdentityListingRouter,
  registerIdentityOrgMembershipRouter,
  registerIncidentContactRouter,
  registerOrganizationRouter,
  registerOrgGroupMembershipRouter
} from "@app/domains/platform/org-management/ce/module";
import {
  registerOrgAdminProjectRouter,
  registerProjectIdentityMembershipRouter,
  registerProjectRouter as registerProjectManagementRouter,
  TProjectsRouterDeps
} from "@app/domains/platform/project-management/ce/module";
import {
  registerAccountRecoveryRouter,
  registerAuthRouter,
  registerUserMfaRouter,
  registerPasswordRouter,
  registerServerAdminUserRouter,
  registerUserActionRouter,
  registerUserActivationRouter,
  registerUserEngagementRouter,
  registerUserRouter as registerUserAccountRouter
} from "@app/domains/platform/user-accounts/ce/module";
import { getConfig } from "@app/lib/config/env";
import { BadRequestError } from "@app/lib/errors";
import { domainTelemetryRecorder } from "@app/server/lib/telemetry";
import { withRoutePrefix } from "@app/server/lib/with-route-prefix";
import { injectCertManagerProjectId } from "@app/server/plugins/inject-cert-manager-project-id";
import { buildMachineIdentitiesRouterDeps } from "@app/server/routes/machine-identities-router-deps";
import { registerCmekRouter } from "@app/server/routes/v1/cmek-router";
import { registerDashboardRouter } from "@app/server/routes/v1/dashboard-router";
import { registerSecretSyncRouter, SECRET_SYNC_REGISTER_ROUTER_MAP } from "@app/server/routes/v1/secret-sync-routers";
import {
  registerSecretValidationRuleRouter,
  SECRET_VALIDATION_RULE_REGISTER_ROUTER_MAP
} from "@app/server/routes/v1/secret-validation-rule-routers";

import { registerAdminRouter } from "./admin-router";
import { registerAnnouncementRouter } from "./announcement-router";
import { APPROVAL_POLICY_REGISTER_ROUTER_MAP } from "./approval-policy-routers";
import { registerProjectBotRouter } from "./bot-router";
import { registerCertManagerAccessRouter } from "./cert-manager-access-routers";
import { registerCertManagerExportRouter } from "./cert-manager-export-router";
import { registerCertManagerInstanceRouter } from "./cert-manager-instance-router";
import { registerCaRouter } from "./certificate-authority-router";
import { CERTIFICATE_AUTHORITY_REGISTER_ROUTER_MAP } from "./certificate-authority-routers";
import { registerGeneralCertificateAuthorityRouter } from "./certificate-authority-routers/general-certificate-authority-router";
import { registerCertificateCleanupRouter } from "./certificate-cleanup-router";
import { registerCertificateInventoryViewRouter } from "./certificate-inventory-view-router";
import { registerCertificatePolicyRouter } from "./certificate-policy-router";
import { registerCertificateProfilesRouter } from "./certificate-profiles-router";
import { registerCertificateRouter } from "./certificate-router";
import { registerDelegatedApprovalCallbackRouter } from "./delegated-approval-callback-router";
import { registerDelegatedApprovalRouter } from "./delegated-approval-router";
import { DEPRECATED_CERTIFICATE_AUTHORITY_REGISTER_ROUTER_MAP } from "./deprecated-certificate-authority-routers";
import { registerDeprecatedCertRouter } from "./deprecated-certificate-router";
import { registerDeprecatedCertificateTemplateRouter } from "./deprecated-certificate-template-router";
import { registerDeprecatedIdentityProjectMembershipRouter } from "./deprecated-identity-project-membership-router";
import { registerDeprecatedPkiAlertRouter } from "./deprecated-pki-alert-router";
import { registerDeprecatedProjectEnvRouter } from "./deprecated-project-env-router";
import { registerDeprecatedProjectMembershipRouter } from "./deprecated-project-membership-router";
import { registerDeprecatedProjectRouter } from "./deprecated-project-router";
import { registerDeprecatedSecretFolderRouter } from "./deprecated-secret-folder-router";
import { registerDeprecatedSecretImportRouter } from "./deprecated-secret-import-router";
import { registerDeprecatedSecretTagRouter } from "./deprecated-secret-tag-router";
import { registerEventRouter } from "./event-router";
import { registerGatewayV1Routers } from "./gateway-routers";
import { registerGroupOrgMembershipRouter } from "./group-org-membership-router";
import { registerGroupProjectRouter } from "./group-project-router";
import { registerCertManagerHsmConnectorRouter } from "./hsm-connector-router";
import { registerIdentityOrgMembershipRemovalRouter } from "./identity-org-membership-router";
import { registerIdentityProjectMembershipRouter } from "./identity-project-membership-router";
import { registerIdentityRouter } from "./identity-router";
import { registerInstanceRouter } from "./instance-router";
import { registerIntegrationAuthRouter } from "./integration-auth-router";
import { registerIntegrationRouter } from "./integration-router";
import { registerInviteOrgRouter } from "./invite-org-router";
import { registerOidcIssuerRouter } from "./oidc-issuer-router";
import { registerOrganizationMembershipsRouter } from "./organization-memberships-router";
import { registerOrgRouter } from "./organization-router";
import { registerOrganizationsEeRouters } from "./organizations-ee-routers";
import { registerPkiAlertRouter } from "./pki-alert-router";
import { registerPkiApplicationRouter } from "./pki-application-router";
import { registerPkiCollectionRouter } from "./pki-collection-router";
import { registerPkiSubscriberRouter } from "./pki-subscriber-router";
import { PKI_SYNC_REGISTER_ROUTER_MAP, registerPkiSyncRouter } from "./pki-sync-routers";
import { registerProjectEnvRouter } from "./project-env-router";
import { registerProjectFolderGrantRouter } from "./project-folder-grant-router";
import { registerProjectGroupMembershipsRouter } from "./project-group-memberships-router";
import { registerProjectKeyRouter } from "./project-key-router";
import { registerProjectMembershipRouter } from "./project-membership-router";
import { registerProjectRouter } from "./project-router";
import { registerProjectsEeRouters } from "./projects-ee-routers";
import { SECRET_REMINDER_REGISTER_ROUTER_MAP } from "./reminder-routers";
import { registerSecretRequestsRouter } from "./secret-requests-router";
import { registerSecretSharingRouter } from "./secret-sharing-router";
import { registerSecretTagRouter } from "./secret-tag-router";
import { registerSignerMembershipRoutes } from "./signer-membership-routers";
import { registerSignerRouter } from "./signer-routers";
import { registerUserFederationRouters } from "./user-federation-routers";
import { registerUserRouter } from "./user-router";
import { registerWebhookRouter } from "./webhook-router";

const projectsRouterDeps = (server: FastifyZodProvider, domains: TDomains): TProjectsRouterDeps => ({
  projectMembershipService: domains.projectManagement.projectMembershipService,
  projectManagementService: domains.projectManagement.projectManagementService,
  // Read per call: routes register before the services exist when the OpenAPI spec is generated.
  projectAccessNotifier: {
    notifyOrgAdminSelfGrant: (input) => server.services.projectAccessNotifier.notifyOrgAdminSelfGrant(input)
  },
  auditLogRecorderService: domains.auditLog.auditLogRecorderService
});

export const registerV1Routes = async (server: FastifyZodProvider, { domains }: { domains: TDomains }) => {
  const machineIdentitiesRouterDeps = buildMachineIdentitiesRouterDeps(server, domains);
  await server.register(
    async (authRouter) => {
      await authRouter.register(registerAuthRouter, {
        sessionService: domains.userAccounts.sessionService,
        secureCookies: getConfig().HTTPS_ENABLED
      });
      await authRouter.register(registerTokenAuthRouter, machineIdentitiesRouterDeps);
      await authRouter.register(registerUniversalAuthRouter, machineIdentitiesRouterDeps);
      await authRouter.register(registerKubernetesAuthRouter, machineIdentitiesRouterDeps);
      await authRouter.register(registerGcpAuthRouter, machineIdentitiesRouterDeps);
      await authRouter.register(registerIdentityAccessTokenRouter, {
        accessTokenService: domains.machineIdentities.accessTokenService,
        clientCertificateHeaderKeys: domains.machineIdentities.clientCertificateHeaderKeys
      });
      await authRouter.register(registerAliCloudAuthRouter, machineIdentitiesRouterDeps);
      await authRouter.register(registerAwsAuthRouter, machineIdentitiesRouterDeps);
      await authRouter.register(registerTlsCertAuthRouter, machineIdentitiesRouterDeps);
      await authRouter.register(registerAzureAuthRouter, machineIdentitiesRouterDeps);
      await authRouter.register(registerOciAuthRouter, machineIdentitiesRouterDeps);
      await authRouter.register(registerOidcAuthRouter, machineIdentitiesRouterDeps);
      await authRouter.register(registerJwtAuthRouter, machineIdentitiesRouterDeps);
      await authRouter.register(registerSpiffeAuthRouter, machineIdentitiesRouterDeps);
      await authRouter.register(registerLdapAuthRouter, machineIdentitiesRouterDeps);
    },
    { prefix: "/auth" }
  );
  await server.register(registerPasswordRouter, {
    prefix: "/password",
    credentialService: domains.userAccounts.credentialService,
    secureCookies: getConfig().HTTPS_ENABLED
  });
  await server.register(registerAccountRecoveryRouter, {
    prefix: "/account-recovery",
    credentialService: domains.userAccounts.credentialService
  });
  await server.register(registerOauthRouter, {
    prefix: "/oauth",
    oauthClientService: domains.oauthServer.oauthClientService,
    oauthAuthorizationService: domains.oauthServer.oauthAuthorizationService,
    oauthTokenService: domains.oauthServer.oauthTokenService,
    oauthTokenExchangeService: domains.oauthServer.oauthTokenExchangeService,
    auditLogRecorderService: domains.auditLog.auditLogRecorderService,
    // Read per call: routes register before the services exist when the OpenAPI spec is generated.
    actorContextService: {
      forPrincipal: (input) => server.services.actorContextService.forPrincipal(input)
    }
  });
  await server.register(registerOidcIssuerRouter, { prefix: "/oidc-issuer" });
  await server.register(
    async (orgRouter) => {
      await orgRouter.register(registerOrgRouter);
      await orgRouter.register(registerMcpConnectionRouter, {
        mcpAccessService: domains.oauthServer.mcpAccessService,
        auditLogRecorderService: domains.auditLog.auditLogRecorderService
      });
      await orgRouter.register(registerOrganizationRouter, {
        organizationsService: domains.organizations.organizationsService,
        orgSsoMethods: domains.userFederationEe.ssoMethodService,
        projectsService: domains.projects.projectsService
      });
      await orgRouter.register(registerIncidentContactRouter, {
        incidentContactsService: domains.orgManagement.incidentContactsService
      });
      await orgRouter.register(registerOrgAiConfigRouter, {
        orgAiConfigService: domains.ai.orgAiConfigService,
        auditLogRecorderService: domains.auditLog.auditLogRecorderService
      });
      await orgRouter.register(registerOrgIdentityRouter, machineIdentitiesRouterDeps);
      await orgRouter.register(registerIdentityOrgMembershipRouter, {
        identityOrgMembershipService: domains.orgManagement.identityOrgMembershipService,
        auditLogRecorderService: domains.auditLog.auditLogRecorderService
      });
      await orgRouter.register(registerIdentityOrgMembershipRemovalRouter);
      await orgRouter.register(registerGroupOrgMembershipRouter);
    },
    { prefix: "/organization" }
  );
  await server.register(registerOrganizationMembershipsRouter, { prefix: "/organizations" });
  await server.register(
    async (orgServer) => {
      await orgServer.register(registerOrgGroupMembershipRouter, {
        orgGroupMembershipService: domains.organizations.orgGroupMembershipService,
        auditLogRecorderService: domains.auditLog.auditLogRecorderService
      });
    },
    { prefix: "/organizations" }
  );
  await registerOrganizationsEeRouters(server, domains);
  await registerUserFederationRouters(server, domains);
  await registerGatewayV1Routers(server, domains);
  await registerProjectsEeRouters(server, domains);
  await server.register(registerAdminRouter, { prefix: "/admin" });
  await server.register(
    async (adminRouter) => {
      const { instanceManagement } = domains;
      await adminRouter.register(registerInstanceSettingsRouter, {
        instanceSettingsService: instanceManagement.instanceSettingsService,
        instanceConfigService: domains.instanceConfigCore.instanceConfigService,
        updateCheck: { getAvailableUpdateVersion: () => server.services.updateCheck.getAvailableUpdateVersion() }
      });
      await adminRouter.register(registerInstanceIdentityRouter, {
        instanceIdentityService: instanceManagement.instanceIdentityService
      });
      await adminRouter.register(registerInstanceEmailDomainRouter, {
        instanceEmailDomains: domains.organizationsEe.emailDomainService
      });
      await adminRouter.register(registerInstanceOrganizationRouter, {
        instanceOrganizationService: instanceManagement.instanceOrganizationService,
        invitationResends: domains.orgManagement.invitationResendService
      });
      await adminRouter.register(registerInstanceOperationsRouter, {
        usageReports: { generateUsageReportCSV: () => server.services.offlineUsageReport.generateUsageReportCSV() },
        scheduledJobService: instanceManagement.scheduledJobService
      });
      await adminRouter.register(registerInstanceEncryptionRouter, {
        instanceEncryptionService: instanceManagement.instanceEncryptionService,
        kmsRootKeyService: domains.kmsCore.kmsRootKeyService
      });
      await adminRouter.register(registerInstanceCacheRouter, {
        cacheInvalidationService: instanceManagement.cacheInvalidationService,
        telemetry: domainTelemetryRecorder(() => server.services.telemetry)
      });
    },
    { prefix: "/admin" }
  );
  await server.register(registerServerAdminUserRouter, {
    prefix: "/admin",
    serverAdminService: domains.userAccounts.serverAdminService
  });
  await server.register(registerInstanceRouter, { prefix: "/instance" });
  await server.register(registerOrgAdminProjectRouter, {
    prefix: "/organization-admin",
    ...projectsRouterDeps(server, domains)
  });
  await server.register(
    async (userRouter) => {
      await userRouter.register(registerUserRouter);
      await userRouter.register(registerUserAccountRouter, {
        userService: domains.userAccounts.userService,
        membershipService: domains.accessControl.membershipService
      });
      await userRouter.register(registerUserMfaRouter, {
        mfaFactorService: domains.userAccounts.mfaFactorService,
        passkeyService: domains.userAccounts.passkeyService,
        mfaLockoutService: domains.userAccounts.mfaLockoutService,
        mfaSessionService: domains.userAccounts.mfaSessionService,
        userService: domains.userAccounts.userService,
        siteUrl: getConfig().SITE_URL
      });
    },
    { prefix: "/user" }
  );
  await server.register(registerAnnouncementRouter, { prefix: "/announcement" });
  await server.register(registerInviteOrgRouter, {
    prefix: "/invite-org",
    invitationService: domains.orgManagement.invitationService,
    invitationResendService: domains.orgManagement.invitationResendService,
    invitationVerificationService: domains.orgManagement.invitationVerificationService
  });
  await server.register(registerUserActionRouter, {
    prefix: "/user-action",
    userActionService: domains.userAccounts.userActionService
  });
  await server.register(registerUserActivationRouter, {
    prefix: "/user-activation",
    secretsActivationService: domains.userAccounts.secretsActivationService
  });
  await server.register(registerDeprecatedSecretImportRouter, { prefix: "/secret-imports" });
  await server.register(registerProjectFolderGrantRouter, { prefix: "/project-folder-grants" });
  await server.register(registerDeprecatedSecretFolderRouter, { prefix: "/folders" });

  await server.register(registerGitHubAppRouter, {
    prefix: "/github-apps",
    gitHubAppsService: domains.appConnections.gitHubAppsService,
    auditLogRecorderService: domains.auditLog.auditLogRecorderService,
    // Read per call: routes register before the services exist when the OpenAPI spec is generated.
    actorContextService: {
      forSession: (input) => server.services.actorContextService.forSession(input)
    }
  });

  await server.register(
    async (projectRouter) => {
      await projectRouter.register(registerDeprecatedProjectRouter);
      await projectRouter.register(registerDeprecatedProjectEnvRouter);
      // depreciated completed in use
      await projectRouter.register(registerProjectKeyRouter);
      await projectRouter.register(registerDeprecatedProjectMembershipRouter);
      await projectRouter.register(registerDeprecatedSecretTagRouter);
    },
    { prefix: "/workspace" }
  );

  await server.register(
    async (projectRouter) => {
      await projectRouter.register(registerProjectRouter);
      await projectRouter.register(registerProjectManagementRouter, {
        projectManagementService: domains.projectManagement.projectManagementService
      });
      await projectRouter.register(registerProjectMembershipRouter, {
        invitationService: domains.orgManagement.invitationService
      });
      await projectRouter.register(registerProjectIdentityRouter, machineIdentitiesRouterDeps);
      await projectRouter.register(registerProjectEnvRouter);
      await projectRouter.register(registerSecretTagRouter);
      await projectRouter.register(registerGroupProjectRouter);
      await projectRouter.register(registerDeprecatedIdentityProjectMembershipRouter, {
        identityProjectMembershipService: domains.projectManagement.identityProjectMembershipService
      });
    },
    { prefix: "/projects" }
  );

  await server.register(
    async (membershipsRouter) => {
      await membershipsRouter.register(registerProjectIdentityMembershipRouter, {
        identityProjectMembershipService: domains.projectManagement.identityProjectMembershipService,
        auditLogRecorderService: domains.auditLog.auditLogRecorderService
      });
      await membershipsRouter.register(registerIdentityProjectMembershipRouter);
      await membershipsRouter.register(registerProjectGroupMembershipsRouter);
    },
    { prefix: "/projects/:projectId/memberships" }
  );

  await server.register(
    async (pkiRouter) => {
      await pkiRouter.register(injectCertManagerProjectId);

      await pkiRouter.register(registerCertManagerHsmConnectorRouter, { prefix: "/hsm-connectors" });

      await pkiRouter.register(
        async (caRouter) => {
          for await (const [caType, router] of Object.entries(CERTIFICATE_AUTHORITY_REGISTER_ROUTER_MAP)) {
            await router(withRoutePrefix(caRouter, `/${caType}`));
          }

          await caRouter.register(registerGeneralCertificateAuthorityRouter);
        },
        {
          prefix: "/ca"
        }
      );
      await pkiRouter.register(registerCertificateRouter, { prefix: "/certificates" });
      await pkiRouter.register(registerCertificatePolicyRouter, { prefix: "/certificate-policies" });
      await pkiRouter.register(
        async (profilesRouter) => {
          await registerCertificateProfilesRouter(profilesRouter as unknown as FastifyZodProvider);
        },
        { prefix: "/certificate-profiles" }
      );
      await pkiRouter.register(registerPkiAlertRouter, { prefix: "/alerts" });
      await pkiRouter.register(
        async (applicationsRouter) => {
          applicationsRouter.addHook("preHandler", async (req) => {
            if (!req.actor?.orgId) return;
            const activeProjectId = await applicationsRouter.services.certManagerProjectResolver.getActiveProjectId(
              req.actor.orgId
            );
            if (!activeProjectId) {
              throw new BadRequestError({
                message: "Set an organization active Certificate Manager project before using Applications."
              });
            }
            if (req.internalCertManagerProjectId !== activeProjectId) {
              throw new BadRequestError({
                message: "Applications are only available on this organization's active Certificate Manager project."
              });
            }
          });
          await applicationsRouter.register(registerPkiApplicationRouter);
        },
        { prefix: "/applications" }
      );
      await pkiRouter.register(registerCertManagerInstanceRouter);
      await pkiRouter.register(registerCertManagerExportRouter);
      await pkiRouter.register(registerSignerRouter, { prefix: "/signers" });
      await pkiRouter.register(registerSignerMembershipRoutes, { prefix: "/signers" });
      await pkiRouter.register(registerCertificateCleanupRouter, { prefix: "/certificate-cleanup" });
      await pkiRouter.register(registerCertificateInventoryViewRouter, { prefix: "/certificate-inventory-views" });
      await pkiRouter.register(registerCertManagerAccessRouter, {
        prefix: "/access",
        projectRoleService: domains.projectManagement.projectRoleService,
        invitationService: domains.orgManagement.invitationService,
        identityProjectMembershipService: domains.projectManagement.identityProjectMembershipService
      });
      await pkiRouter.register(
        async (pkiSyncRouter) => {
          await registerPkiSyncRouter(pkiSyncRouter as unknown as FastifyZodProvider);
          for await (const [destination, router] of Object.entries(PKI_SYNC_REGISTER_ROUTER_MAP)) {
            await router(withRoutePrefix(pkiSyncRouter, `/${destination}`));
          }
        },
        { prefix: "/syncs" }
      );
    },
    { prefix: "/cert-manager" }
  );

  // NOTE: THESE /pki/* ENDPOINTS ARE TO BE DEPRECATED IN FAVOR OF /cert-manager/*
  // DO NOT EXTEND THEM ANYMORE!!!
  await server.register(
    async (pkiRouter) => {
      await pkiRouter.register(injectCertManagerProjectId);
      await pkiRouter.register(registerCaRouter, { prefix: "/ca" });
      await pkiRouter.register(
        async (caRouter) => {
          for await (const [caType, router] of Object.entries(DEPRECATED_CERTIFICATE_AUTHORITY_REGISTER_ROUTER_MAP)) {
            await router(withRoutePrefix(caRouter, `/${caType}`));
          }
        },
        {
          prefix: "/ca"
        }
      );
      await pkiRouter.register(registerDeprecatedCertRouter, { prefix: "/certificates" });
      await pkiRouter.register(registerDeprecatedCertificateTemplateRouter, { prefix: "/certificate-templates" });
      await pkiRouter.register(
        async (pkiProfilesRouter) => {
          await registerCertificateProfilesRouter(pkiProfilesRouter as unknown as FastifyZodProvider, false);
        },
        { prefix: "/certificate-profiles" }
      );
      await pkiRouter.register(registerDeprecatedPkiAlertRouter, { prefix: "/alerts" });
      await pkiRouter.register(registerPkiCollectionRouter, { prefix: "/collections" });
      await pkiRouter.register(registerPkiSubscriberRouter, { prefix: "/subscribers" });
      await pkiRouter.register(
        async (pkiSyncRouter) => {
          await registerPkiSyncRouter(pkiSyncRouter as unknown as FastifyZodProvider, false);
          for await (const [destination, router] of Object.entries(PKI_SYNC_REGISTER_ROUTER_MAP)) {
            await router(withRoutePrefix(pkiSyncRouter, `/${destination}`), false);
          }
        },
        { prefix: "/syncs" }
      );
    },
    { prefix: "/pki" }
  );

  await server.register(registerProjectBotRouter, { prefix: "/bot" });
  await server.register(registerIntegrationRouter, { prefix: "/integration" });
  await server.register(registerIntegrationAuthRouter, { prefix: "/integration-auth" });
  await server.register(registerWebhookRouter, { prefix: "/webhooks" });
  await server.register(registerIdentityRouter, { prefix: "/identities" });
  await server.register(registerDomainIdentityRouter, { prefix: "/identities", ...machineIdentitiesRouterDeps });
  await server.register(registerIdentityListingRouter, {
    prefix: "/identities",
    identityListingService: domains.orgManagement.identityListingService
  });

  await server.register(
    async (secretSharingRouter) => {
      await secretSharingRouter.register(registerSecretSharingRouter);
      await secretSharingRouter.register(registerSecretRequestsRouter, { prefix: "/requests" });
    },
    { prefix: "/shared-secrets" }
  );

  await server.register(registerUserEngagementRouter, {
    prefix: "/user-engagement",
    userEngagementService: domains.userAccounts.userEngagementService
  });
  await server.register(registerDashboardRouter, { prefix: "/dashboard" });
  await server.register(registerCmekRouter, { prefix: "/kms" });

  await server.register(
    async (appConnectionRouter) => {
      const appConnectionServices = {
        appConnectionsService: domains.appConnections.appConnectionsService,
        connectionAccessService: domains.appConnections.connectionAccessService,
        providers: domains.appConnections.providerLookups,
        providerRegistry: domains.appConnections.providerRegistry,
        auditLogRecorderService: domains.auditLog.auditLogRecorderService,
        telemetry: domainTelemetryRecorder(() => server.services.telemetry)
      };

      // register generic app connection endpoints
      await appConnectionRouter.register((genericRouter: FastifyZodProvider) =>
        registerAppConnectionRouter(genericRouter, appConnectionServices)
      );

      // register service specific endpoints (app-connections/aws, app-connections/github, etc.)
      // routes are registered on the shared context with the destination baked into the URL —
      // a register({ prefix }) per destination would create hundreds of encapsulated contexts
      // and overflow the call stack during Fastify's onReady boot walk
      for await (const [app, router] of Object.entries(APP_CONNECTION_REGISTER_ROUTER_MAP)) {
        await router(withRoutePrefix(appConnectionRouter, `/${app}`), appConnectionServices);
      }
    },
    { prefix: "/app-connections" }
  );

  await server.register(
    async (secretSyncRouter) => {
      // register generic secret sync endpoints
      await secretSyncRouter.register(registerSecretSyncRouter);

      // register service specific secret sync endpoints (secret-syncs/aws-parameter-store, secret-syncs/github, etc.)
      // see app-connections above: routes share one context with the destination baked into the URL
      for await (const [destination, router] of Object.entries(SECRET_SYNC_REGISTER_ROUTER_MAP)) {
        await router(withRoutePrefix(secretSyncRouter, `/${destination}`));
      }
    },
    { prefix: "/secret-syncs" }
  );

  await server.register(
    async (validationRuleRouter) => {
      await validationRuleRouter.register(registerSecretValidationRuleRouter);

      for await (const [type, router] of Object.entries(SECRET_VALIDATION_RULE_REGISTER_ROUTER_MAP)) {
        await router(withRoutePrefix(validationRuleRouter, `/${type}`));
      }
    },
    { prefix: "/secret-validation-rules" }
  );

  await server.register(
    async (reminderRouter) => {
      // register service specific reminder endpoints (reminders/secret)
      for await (const [reminderType, router] of Object.entries(SECRET_REMINDER_REGISTER_ROUTER_MAP)) {
        await router(withRoutePrefix(reminderRouter, `/${reminderType}`));
      }
    },
    { prefix: "/reminders" }
  );

  await server.register(registerEventRouter, { prefix: "/events" });
  await server.register(registerDelegatedApprovalRouter, { prefix: "/delegated-approvals" });
  await server.register(registerDelegatedApprovalCallbackRouter, { prefix: "/delegated-approvals" });
  await server.register(
    async (approvalPolicyRouter) => {
      // Register policy type-specific endpoints
      for await (const [type, router] of Object.entries(APPROVAL_POLICY_REGISTER_ROUTER_MAP)) {
        await router(withRoutePrefix(approvalPolicyRouter, `/${type}`));
      }
    },
    { prefix: "/approval-policies" }
  );
};
