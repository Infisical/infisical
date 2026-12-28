import type { TDomainKeyStore } from "@app/domains/lib/key-store";

import { TLastLoginDebounceCache } from "../services/dependencies";

// Frozen: KeyStorePrefixes.IdentityLastLoginDebounce in @app/keystore/keystore and the window legacy used.
const debounceKey = (identityId: string) => `identity-last-login-debounce:${identityId}`;
const DEBOUNCE_SECONDS = 10;

export class LastLoginDebounceCache implements TLastLoginDebounceCache {
  constructor(private readonly keyStore: TDomainKeyStore) {}

  async claim(identityId: string): Promise<boolean> {
    return Boolean(await this.keyStore.setItemWithExpiryNX(debounceKey(identityId), DEBOUNCE_SECONDS, "1"));
  }
}
