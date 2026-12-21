import { RuleViolationError } from "@app/domains/lib/errors";
import { RootKeyEncryptionStrategy, TKmsRootKeyService } from "@app/domains/platform/kms-core/ce/module";
import { PlanFeature, TLicenseService } from "@app/domains/platform/license/ce/module";

// How the instance's root key is protected, as the admin console changes it. Callers check that the actor is an
// instance admin.
export type TInstanceEncryptionService = {
  // Needs HSM on the instance's plan. Refuses a strategy that is not configured or is already the one in use.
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

    const { strategies } = await this.kmsRootKeyService.listEncryptionStrategies();
    const configured = strategies.find((option) => option.strategy === strategy);
    if (!configured) throw new RuleViolationError({ message: "Invalid encryption strategy" });
    if (configured.enabled) {
      throw new RuleViolationError({ message: "The selected encryption strategy is already enabled" });
    }

    await this.kmsRootKeyService.updateEncryptionStrategy(strategy);
  }
}
