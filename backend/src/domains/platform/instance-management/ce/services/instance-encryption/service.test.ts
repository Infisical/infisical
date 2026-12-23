import { RuleViolationError } from "@app/domains/lib/errors";
import { RootKeyEncryptionStrategy, TKmsRootKeyService } from "@app/domains/platform/kms-core/ce/module";
import { FakeKmsCore } from "@app/domains/platform/kms-core/ce/testing/fake-kms-core";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { testFeatures } from "@app/domains/platform/license/ce/testing/test-features";

import { InstanceEncryptionService } from "./service";

const arrange = ({ hsm }: { hsm: boolean }) => {
  const licenseService = new FakeLicenseService();
  licenseService.instance.features = { ...testFeatures(), hsm };
  const changed: RootKeyEncryptionStrategy[] = [];
  const kmsRootKeyService: TKmsRootKeyService = Object.assign(new FakeKmsCore().kmsRootKeyService, {
    updateEncryptionStrategy: async (strategy: RootKeyEncryptionStrategy) => {
      changed.push(strategy);
    }
  });
  return { service: new InstanceEncryptionService(kmsRootKeyService, licenseService), changed };
};

describe("InstanceEncryptionService.changeStrategy", () => {
  test("should switch the strategy when the plan has HSM", async () => {
    // Setup
    const { service, changed } = arrange({ hsm: true });

    // Action
    await service.changeStrategy(RootKeyEncryptionStrategy.HSM);

    // Assert
    expect(changed).toEqual([RootKeyEncryptionStrategy.HSM]);
  });

  test("should refuse any switch, even to software, when the plan has no HSM", async () => {
    // Setup
    const { service, changed } = arrange({ hsm: false });

    // Action
    const result = service.changeStrategy(RootKeyEncryptionStrategy.Software);

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({
        message: "Failed to update encryption strategy due to plan restriction. Upgrade to Infisical's Enterprise plan."
      })
    );
    expect(changed).toEqual([]);
  });
});
