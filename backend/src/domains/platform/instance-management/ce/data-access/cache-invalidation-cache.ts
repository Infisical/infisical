import type { TDomainKeyStore } from "@app/domains/lib/key-store";

import { TCacheInvalidationCache } from "../services/dependencies";

// Frozen: pods of the previous release read and write the same flag during a rolling deploy.
const RUNNING_KEY = "invalidating-cache";
// Outlives any real run, so a job that dies silently cannot leave the flag up forever.
const RUNNING_TTL_SECONDS = 1800;

export class CacheInvalidationCache implements TCacheInvalidationCache {
  constructor(private readonly keyStore: TDomainKeyStore) {}

  async markRunning(): Promise<void> {
    await this.keyStore.setItemWithExpiry(RUNNING_KEY, RUNNING_TTL_SECONDS, "true");
  }

  async clearRunning(): Promise<void> {
    await this.keyStore.deleteItem(RUNNING_KEY);
  }

  async isRunning(): Promise<boolean> {
    return (await this.keyStore.getItem(RUNNING_KEY)) !== null;
  }
}
