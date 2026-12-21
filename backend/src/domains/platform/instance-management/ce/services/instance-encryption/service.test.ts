import { RuleViolationError } from "@app/domains/lib/errors";
import { RootKeyEncryptionStrategy, TKmsRootKeyService } from "@app/domains/platform/kms-core/ce/module";
import { FakeKmsCore } from "@app/domains/platform/kms-core/ce/testing/fake-kms-core";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { testFeatures } from "@app/domains/platform/license/ce/testing/test-features";

import { InstanceEncryptionService } from "./service";

const arrange = ({ hsm = true }: { hsm?: boolean } = {}) => {
  const licenseService = new FakeLicenseService();
  licenseService.instance.features = { ...testFeatures(), hsm };
  const changed: RootKeyEncryptionStrategy[] = [];
  // Software in use, HSM configured, as on an instance that has just been given an HSM.
  const kmsRootKeyService: TKmsRootKeyService = Object.assign(new FakeKmsCore().kmsRootKeyService, {
    listEncryptionStrategies: async () => ({
      strategies: [{ strategy: RootKeyEncryptionStrategy.Software, enabled: true }]
    }),
    updateEncryptionStrategy: async (strategy: RootKeyEncryptionStrategy) => {
      changed.push(strategy);
    }
  });
  return { service: new InstanceEncryptionService(kmsRootKeyService, licenseService), kmsRootKeyService, changed };
};

describe("InstanceEncryptionService.changeStrategy", () => {
  test("should switch to a configured strategy that is not in use", async () => {
    // Setup
    const { service, kmsRootKeyService, changed } = arrange();
    kmsRootKeyService.listEncryptionStrategies = async () => ({
      strategies: [
        { strategy: RootKeyEncryptionStrategy.Software, enabled: true },
        { strategy: RootKeyEncryptionStrategy.HSM, enabled: false }
      ]
    });

    // Action
    await service.changeStrategy(RootKeyEncryptionStrategy.HSM);

    // Assert
    expect(changed).toEqual([RootKeyEncryptionStrategy.HSM]);
  });

  test.each([
    [
      "the plan has no HSM",
      { hsm: false },
      RootKeyEncryptionStrategy.Software,
      "Failed to update encryption strategy due to plan restriction. Upgrade to Infisical's Enterprise plan."
    ],
    ["the strategy is not configured", {}, RootKeyEncryptionStrategy.HSM, "Invalid encryption strategy"],
    [
      "the strategy is already in use",
      {},
      RootKeyEncryptionStrategy.Software,
      "The selected encryption strategy is already enabled"
    ]
  ])("should refuse and change nothing when %s", async (_label, options, strategy, message) => {
    // Setup
    const { service, changed } = arrange(options);

    // Action
    const result = service.changeStrategy(strategy);

    // Assert
    await expect(result).rejects.toThrow(new RuleViolationError({ message }));
    expect(changed).toEqual([]);
  });
});
