import type { TDomainKeyStore } from "@app/domains/lib/key-store";
import { getConfig, getSecretScanningScanBudgetMs } from "@app/lib/config/env";

import { TFullScanLeaseCache } from "../services/dependencies";

// Frozen: pods of the previous release hold and check the same key.
const leaseKey = (resourceId: string) => `secret-scanning-v2-full-scan-lease-${resourceId}`;

export class FullScanLeaseCache implements TFullScanLeaseCache {
  constructor(private readonly keyStore: TDomainKeyStore) {}

  async acquire({ resourceId, scanId }: { resourceId: string; scanId: string }): Promise<boolean> {
    const key = leaseKey(resourceId);
    const ttlSeconds = Math.ceil(getSecretScanningScanBudgetMs(getConfig()) / 1000);

    if (await this.keyStore.setItemWithExpiryNX(key, ttlSeconds, scanId)) return true;
    if ((await this.keyStore.getItemPrimary(key)) !== scanId) return false;

    await this.keyStore.setItemWithExpiry(key, ttlSeconds, scanId);
    return true;
  }

  async release({ resourceId, scanId }: { resourceId: string; scanId: string }): Promise<void> {
    const key = leaseKey(resourceId);
    if ((await this.keyStore.getItemPrimary(key)) === scanId) await this.keyStore.deleteItem(key);
  }
}
