import type { TTelemetryRecorder } from "@app/domains/lib/telemetry";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { TKmsRootKeyService } from "@app/domains/platform/kms-core/ce/module";

import { TCacheInvalidationService } from "../services/cache-invalidation/service";
import { TInstanceEmailDomainService } from "../services/instance-email-domains/service";
import { TInstanceEncryptionService } from "../services/instance-encryption/service";
import { TInstanceIdentityService } from "../services/instance-identities/service";
import { TInstanceOrganizationService } from "../services/instance-organizations/service";
import { TInstanceSettingsService } from "../services/instance-settings/service";

// Passed in at mount. Routes never read from server.services.
export type TInstanceSettingsRouterDeps = {
  instanceSettingsService: TInstanceSettingsService;
  instanceConfigService: TInstanceConfigService;
};

export type TInstanceIdentityRouterDeps = { instanceIdentityService: TInstanceIdentityService };

export type TInstanceEmailDomainRouterDeps = { instanceEmailDomainService: TInstanceEmailDomainService };

export type TInstanceCacheRouterDeps = {
  cacheInvalidationService: TCacheInvalidationService;
  telemetry: TTelemetryRecorder;
};

export type TInstanceEncryptionRouterDeps = {
  instanceEncryptionService: TInstanceEncryptionService;
  kmsRootKeyService: TKmsRootKeyService;
};

export type TInstanceOrganizationRouterDeps = { instanceOrganizationService: TInstanceOrganizationService };
