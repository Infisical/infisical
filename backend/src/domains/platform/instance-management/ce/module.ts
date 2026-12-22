import type { TDomainCronTrigger, TDomainQueue } from "@app/domains/lib/jobs";
import { TDomainKeyStore } from "@app/domains/lib/key-store";
import { TDomainMailer } from "@app/domains/lib/mail";
import { TMembershipService } from "@app/domains/platform/access-control/ce/module";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { TKmsRootKeyService } from "@app/domains/platform/kms-core/ce/module";
import { TLicenseService, TUsageMeteringService } from "@app/domains/platform/license/ce/module";
import { TIdentityService } from "@app/domains/platform/machine-identities/ce/module";
import { TOrganizationsService, TOrgUserMembershipService } from "@app/domains/platform/organizations/ce/module";
import {
  TCredentialService,
  TFederatedAccountService,
  TInviteeAccountService,
  TOneTimeTokenService,
  TServerAdminService,
  TSessionIssuanceService,
  TUserService
} from "@app/domains/platform/user-accounts/ce/module";
import { TMicrosoftTeamsIntegrationService } from "@app/domains/platform/workflow-integrations/ce/module";
import { TSecretsCacheService } from "@app/domains/secrets-manager/secrets/ce/module";

import { CacheInvalidationCache } from "./data-access/cache-invalidation-cache";
import { SetupToken } from "./models/setup-token";
import { CacheInvalidationService, TCacheInvalidationService } from "./services/cache-invalidation/service";
import { CacheInvalidationQueue } from "./services/helpers/cache-invalidation-queue";
import { InstanceEncryptionService, TInstanceEncryptionService } from "./services/instance-encryption/service";
import { InstanceIdentityService, TInstanceIdentityService } from "./services/instance-identities/service";
import { InstanceOrganizationService, TInstanceOrganizationService } from "./services/instance-organizations/service";
import {
  InstanceSettingsService,
  TInstanceRuntimeConfig,
  TInstanceSettingsService
} from "./services/instance-settings/service";
import { InstanceSetupService, TInstanceSetupService } from "./services/instance-setup/service";
import { ScheduledJobService, TScheduledJobService } from "./services/scheduled-jobs/service";

export { CacheType } from "./models/cache-invalidation";
export { InstanceSetupErrorName, InstanceSetupPlan } from "./models/instance-setup-plan";
export { registerInstanceCacheRouter } from "./router/cache-router";
export { registerInstanceEmailDomainRouter } from "./router/email-domain-router";
export { registerInstanceEncryptionRouter } from "./router/encryption-router";
export { registerInstanceIdentityRouter } from "./router/identity-router";
export { registerInstanceOperationsRouter } from "./router/operations-router";
export { registerInstanceOrganizationRouter } from "./router/organization-router";
export { SanitizedInstanceConfigSchema } from "./router/instance-config-schema";
export { registerInstanceSettingsRouter } from "./router/settings-router";
export type { TCacheInvalidationService } from "./services/cache-invalidation/service";
export type { TInstanceEmailDomains } from "./services/dependencies";
export type { TInstanceEncryptionService } from "./services/instance-encryption/service";
export type { TInstanceIdentityService } from "./services/instance-identities/service";
export type { TInstanceOrganizationService } from "./services/instance-organizations/service";
export type { TInstanceSettingsService } from "./services/instance-settings/service";
export type { TInstanceAdminIdentity, TInstanceSetupService } from "./services/instance-setup/service";
export type { TScheduledJobService } from "./services/scheduled-jobs/service";

export type TInstanceManagementDeps = {
  mailer: TDomainMailer;
  kmsRootKeyService: TKmsRootKeyService;
  membershipService: TMembershipService;
  userService: TUserService;
  inviteeAccountService: TInviteeAccountService;
  oneTimeTokenService: TOneTimeTokenService;
  keyStore: TDomainKeyStore;
  queueService: TDomainQueue;
  cronJob: TDomainCronTrigger;
  instanceConfigService: TInstanceConfigService;
  federatedAccountService: TFederatedAccountService;
  microsoftTeamsIntegrationService: TMicrosoftTeamsIntegrationService;
  identityService: TIdentityService;
  organizationsService: TOrganizationsService;
  licenseService: TLicenseService;
  serverAdminService: TServerAdminService;
  credentialService: TCredentialService;
  sessionIssuanceService: TSessionIssuanceService;
  orgUserMembershipService: TOrgUserMembershipService;
  usageMeteringService: TUsageMeteringService;
  secretsCacheService: TSecretsCacheService;
  // setupToken is INSTANCE_SETUP_TOKEN: unset leaves setup open to whoever reaches the instance first.
  config: {
    isCloud: boolean;
    isDevelopmentMode: boolean;
    siteUrl?: string;
    setupToken?: string;
    allowCronJobTrigger: boolean;
    runtime: Omit<TInstanceRuntimeConfig, "isSetupTokenConfigured">;
  };
};

// The instance admin console: what an instance admin does across every org. Each service orchestrates the domains
// that own the data, and the routes check that the caller is an instance admin.
export class InstanceManagementModule {
  readonly instanceSettingsService: TInstanceSettingsService;

  readonly instanceIdentityService: TInstanceIdentityService;

  readonly cacheInvalidationService: TCacheInvalidationService;

  readonly instanceSetupService: TInstanceSetupService;

  readonly instanceOrganizationService: TInstanceOrganizationService;

  readonly instanceEncryptionService: TInstanceEncryptionService;

  readonly scheduledJobService: TScheduledJobService;

  constructor(private readonly deps: TInstanceManagementDeps) {
    this.instanceSettingsService = new InstanceSettingsService(
      deps.instanceConfigService,
      deps.federatedAccountService,
      deps.microsoftTeamsIntegrationService,
      deps.licenseService,
      { ...deps.config.runtime, isSetupTokenConfigured: Boolean(deps.config.setupToken) }
    );
    this.instanceIdentityService = new InstanceIdentityService(deps.identityService, deps.instanceConfigService);
    this.cacheInvalidationService = new CacheInvalidationService(
      deps.queueService,
      new CacheInvalidationCache(deps.keyStore),
      deps.secretsCacheService
    );
    this.instanceSetupService = new InstanceSetupService(
      deps.instanceConfigService,
      deps.serverAdminService,
      deps.credentialService,
      deps.sessionIssuanceService,
      deps.identityService,
      deps.orgUserMembershipService,
      deps.usageMeteringService,
      deps.licenseService,
      SetupToken.of(deps.config.setupToken),
      deps.config.isCloud
    );
    this.instanceOrganizationService = new InstanceOrganizationService(
      deps.organizationsService,
      deps.orgUserMembershipService,
      deps.membershipService,
      deps.userService,
      deps.inviteeAccountService,
      deps.oneTimeTokenService,
      deps.licenseService,
      deps.usageMeteringService,
      deps.mailer,
      deps.config
    );
    this.instanceEncryptionService = new InstanceEncryptionService(deps.kmsRootKeyService, deps.licenseService);
    this.scheduledJobService = new ScheduledJobService(deps.cronJob, deps.config.allowCronJobTrigger);
  }

  start(): void {
    this.deps.queueService.start(CacheInvalidationQueue.name, async (job) =>
      this.cacheInvalidationService.invalidate(job.data.data.type)
    );
  }
}
