import type { TDomainKeyStore } from "@app/domains/lib/key-store";
import { SECRET_MANAGER_CACHE_PREFIX } from "@app/keystore/keystore";

import { TSecretsReadCache } from "../services/dependencies";

// The legacy secrets DAL still writes these keys, under this same prefix.
const ALL_KEYS_PATTERN = `${SECRET_MANAGER_CACHE_PREFIX}:*`;

export class SecretsReadCache implements TSecretsReadCache {
  constructor(private readonly keyStore: TDomainKeyStore) {}

  async clear(): Promise<void> {
    await this.keyStore.deleteItems({ pattern: ALL_KEYS_PATTERN });
  }
}
