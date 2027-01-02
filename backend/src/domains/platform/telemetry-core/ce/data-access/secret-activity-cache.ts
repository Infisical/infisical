import type { TDomainKeyStore } from "@app/domains/lib/key-store";

import type { TSecretActivityCache } from "../services/dependencies";

// Frozen: pods of the previous release add to and report the same counters.
const ActivityKeys = {
  secretsProcessed: "telemetry-secret-processed",
  operations: "telemetry-secret-operations"
};

export class SecretActivityCache implements TSecretActivityCache {
  constructor(private readonly keyStore: TDomainKeyStore) {}

  async add(numberOfSecrets: number): Promise<void> {
    await this.keyStore.incrementBy(ActivityKeys.secretsProcessed, numberOfSecrets);
    await this.keyStore.incrementBy(ActivityKeys.operations, 1);
  }

  async read() {
    return {
      secretsProcessed: parseInt((await this.keyStore.getItem(ActivityKeys.secretsProcessed)) || "0", 10),
      operations: parseInt((await this.keyStore.getItem(ActivityKeys.operations)) || "0", 10)
    };
  }

  async reset(): Promise<void> {
    await this.keyStore.deleteItem(ActivityKeys.secretsProcessed);
    await this.keyStore.deleteItem(ActivityKeys.operations);
  }
}
