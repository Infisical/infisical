import type { TDomainKeyStore } from "@app/domains/lib/key-store";
import { logger } from "@app/lib/logger";

import { TSpiffeKidMissCache } from "../services/dependencies";

// Frozen: KeyStorePrefixes.SpiffeKidMissRefresh in @app/keystore/keystore and the cooldown legacy used.
const kidMissKey = (configId: string) => `spiffe-kid-miss-refresh:${configId}`;
const KID_MISS_REFRESH_COOLDOWN_SECONDS = 30;

export class SpiffeKidMissCache implements TSpiffeKidMissCache {
  constructor(private readonly keyStore: TDomainKeyStore) {}

  async claimRefresh(configId: string): Promise<boolean> {
    try {
      return Boolean(
        await this.keyStore.setItemWithExpiryNX(kidMissKey(configId), KID_MISS_REFRESH_COOLDOWN_SECONDS, "1")
      );
    } catch (error) {
      logger.warn(error, `SPIFFE auth: skipping kid-miss bundle refresh, keystore unavailable [configId=${configId}]`);
      return false;
    }
  }
}
