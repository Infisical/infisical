import type { TDomainKeyStore } from "@app/domains/lib/key-store";

import { TClientSecretUsageDebounceCache } from "../services/dependencies";

// Frozen: KeyStorePrefixes.IdentityUaClientSecretUsageDebounce in @app/keystore/keystore and the window legacy used.
const debounceKey = (clientSecretId: string) => `identity-ua-client-secret-usage-debounce:${clientSecretId}`;
const DEBOUNCE_SECONDS = 10;

// A login storm on one unlimited client secret writes its usage once per window instead of queuing on its row lock.
export class ClientSecretUsageDebounceCache implements TClientSecretUsageDebounceCache {
  constructor(private readonly keyStore: TDomainKeyStore) {}

  async claim(clientSecretId: string): Promise<boolean> {
    return Boolean(await this.keyStore.setItemWithExpiryNX(debounceKey(clientSecretId), DEBOUNCE_SECONDS, "1"));
  }
}
