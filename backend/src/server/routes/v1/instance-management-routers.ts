import type { TDomains } from "@app/domains/domains";
import {
  registerInstanceCacheRouter,
  registerInstanceEmailDomainRouter,
  registerInstanceEncryptionRouter,
  registerInstanceIdentityRouter,
  registerInstanceOperationsRouter,
  registerInstanceOrganizationRouter,
  registerInstanceSettingsRouter,
  registerInstanceSetupRouter,
  registerInstanceUserRouter,
  TInstanceSetupTelemetry
} from "@app/domains/platform/instance-management/ce/module";
import { getConfig } from "@app/lib/config/env";
import { domainTelemetryRecorder } from "@app/server/lib/telemetry";
import { PostHogEventTypes } from "@app/services/telemetry/telemetry-types";

// The admin console, under /api/v1/admin. Legacy services are read per call: routes register before they exist when
// the OpenAPI spec is generated.
export const registerInstanceManagementRouters = async (server: FastifyZodProvider, domains: TDomains) => {
  const { instanceManagement } = domains;
  const appCfg = getConfig();
  const telemetry = domainTelemetryRecorder(() => server.services.telemetry);

  const setupTelemetry: TInstanceSetupTelemetry = {
    recordSetup: async ({ plan, user, organization }) => {
      const telemetryService = server.services.telemetry;
      const distinctId = user.username ?? "";
      const email = user.email ?? "";

      await telemetryService.sendPostHogEvents({
        event: PostHogEventTypes.AdminInit,
        distinctId,
        properties: { username: user.username, email, lastName: user.lastName || "", firstName: user.firstName || "" }
      });
      void telemetryService.sendPostHogEvents({
        event: PostHogEventTypes.UserSignedUp,
        distinctId,
        properties: { username: user.username, email, signupMethod: plan.signupMethod }
      });
      void telemetryService.sendPostHogEvents({
        event: PostHogEventTypes.OrganizationCreated,
        distinctId,
        organizationId: organization.id,
        properties: { name: organization.name }
      });

      const identifyAs = user.username ?? user.email ?? "";
      if (identifyAs) {
        void telemetryService.identifyUser(
          identifyAs,
          {
            email: user.email ?? undefined,
            username: user.username,
            userId: user.id,
            firstName: user.firstName ?? undefined,
            lastName: user.lastName ?? undefined,
            superAdmin: true
          },
          { skipDedup: true }
        );
      }
    }
  };

  await server.register(
    async (adminRouter) => {
      await adminRouter.register(registerInstanceSetupRouter, {
        instanceSetup: { setUp: (input) => server.services.instanceSetup.setUp(input) },
        setupTelemetry,
        config: {
          secureCookies: appCfg.HTTPS_ENABLED,
          defaultOrganizationName: appCfg.INITIAL_ORGANIZATION_NAME
        }
      });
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
        invitationResends: domains.orgManagement.invitationResendService,
        organizationFlows: {
          createOrganization: (input) => server.services.instanceOrganization.createOrganization(input),
          removeMember: (input) => server.services.instanceOrganization.removeMember(input),
          deleteOrganization: (orgId) => server.services.orgDeletion.deleteOrganization(orgId)
        },
        telemetry
      });
      await adminRouter.register(registerInstanceUserRouter, {
        userDeletion: { deleteUsers: (target) => server.services.instanceUser.deleteUsers(target) }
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
        telemetry
      });
    },
    { prefix: "/admin" }
  );
};
