import type { TDomainQueue } from "@app/domains/lib/jobs";
import { TDomainKeyStore } from "@app/domains/lib/key-store";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
import { TIdentityService } from "@app/domains/platform/machine-identities/ce/module";
import { TOrganizationsService } from "@app/domains/platform/organizations/ce/module";
import { TFederatedAccountService } from "@app/domains/platform/user-accounts/ce/module";
import { TMicrosoftTeamsIntegrationService } from "@app/domains/platform/workflow-integrations/ce/module";

import { CacheInvalidationCache } from "./data-access/cache-invalidation-cache";
import { CacheInvalidationService, TCacheInvalidationService } from "./services/cache-invalidation/service";
import { TInstanceEmailDomains } from "./services/dependencies";
import { CacheInvalidationQueue } from "./services/helpers/cache-invalidation-queue";
import { InstanceEmailDomainService, TInstanceEmailDomainService } from "./services/instance-email-domains/service";
import { InstanceIdentityService, TInstanceIdentityService } from "./services/instance-identities/service";
import { InstanceSettingsService, TInstanceSettingsService } from "./services/instance-settings/service";

export { CacheType } from "./models/cache-invalidation";
export { registerInstanceCacheRouter } from "./router/cache-router";
export { registerInstanceEmailDomainRouter } from "./router/email-domain-router";
export { registerInstanceIdentityRouter } from "./router/identity-router";
export { SanitizedInstanceConfigSchema } from "./router/instance-config-schema";
export { registerInstanceSettingsRouter } from "./router/settings-router";
export type { TCacheInvalidationService } from "./services/cache-invalidation/service";
export type { TInstanceEmailDomains } from "./services/dependencies";
export type { TInstanceEmailDomainService } from "./services/instance-email-domains/service";
export type { TInstanceIdentityService } from "./services/instance-identities/service";
export type { TInstanceSettingsService } from "./services/instance-settings/service";

export type TInstanceManagementDeps = {
  keyStore: TDomainKeyStore;
  queueService: TDomainQueue;
  instanceConfigService: TInstanceConfigService;
  federatedAccountService: TFederatedAccountService;
  microsoftTeamsIntegrationService: TMicrosoftTeamsIntegrationService;
  identityService: TIdentityService;
  organizationsService: TOrganizationsService;
  licenseService: TLicenseService;
  instanceEmailDomains: TInstanceEmailDomains;
  config: { isCloud: boolean };
};

// The instance admin console: what an instance admin does across every org. Each service orchestrates the domains
// that own the data, and the routes check that the caller is an instance admin.
export class InstanceManagementModule {
  readonly instanceSettingsService: TInstanceSettingsService;

  readonly instanceIdentityService: TInstanceIdentityService;

  readonly instanceEmailDomainService: TInstanceEmailDomainService;

  readonly cacheInvalidationService: TCacheInvalidationService;

  constructor(private readonly deps: TInstanceManagementDeps) {
    this.instanceSettingsService = new InstanceSettingsService(
      deps.instanceConfigService,
      deps.federatedAccountService,
      deps.microsoftTeamsIntegrationService
    );
    this.instanceIdentityService = new InstanceIdentityService(deps.identityService, deps.instanceConfigService);
    this.instanceEmailDomainService = new InstanceEmailDomainService(
      deps.instanceEmailDomains,
      deps.organizationsService,
      deps.licenseService,
      deps.config.isCloud
    );
    this.cacheInvalidationService = new CacheInvalidationService(
      deps.queueService,
      new CacheInvalidationCache(deps.keyStore)
    );
  }

  start(): void {
    this.deps.queueService.start(CacheInvalidationQueue.name, async (job) =>
      this.cacheInvalidationService.invalidate(job.data.data.type)
    );
  }
}
