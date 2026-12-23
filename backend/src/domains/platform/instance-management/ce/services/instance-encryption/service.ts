import { RuleViolationError } from "@app/domains/lib/errors";
import { RootKeyEncryptionStrategy, TKmsRootKeyService } from "@app/domains/platform/kms-core/ce/module";
import { PlanFeature, TLicenseService } from "@app/domains/platform/license/ce/module";

// Callers check the actor is an instance admin.
export type TInstanceEncryptionService = {
  // Needs HSM on the plan.
  changeStrategy(strategy: RootKeyEncryptionStrategy): Promise<void>;
};

export class InstanceEncryptionService implements TInstanceEncryptionService {
  constructor(
    private readonly kmsRootKeyService: TKmsRootKeyService,
    private readonly licenseService: TLicenseService
  ) {}

  async changeStrategy(strategy: RootKeyEncryptionStrategy): Promise<void> {
    if (!this.licenseService.getInstanceEntitlements().plan().has(PlanFeature.Hsm)) {
      throw new RuleViolationError({
        message: "Failed to update encryption strategy due to plan restriction. Upgrade to Infisical's Enterprise plan."
      });
    }

    await this.kmsRootKeyService.updateEncryptionStrategy(strategy);
  }
}
