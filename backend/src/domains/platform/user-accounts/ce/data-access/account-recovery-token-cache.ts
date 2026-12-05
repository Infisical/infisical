import type { TDomainKeyStore } from "@app/domains/lib/key-store";
import { KeyStorePrefixes } from "@app/keystore/keystore";

import { TAccountRecoveryTokenCache } from "../services/dependencies";

// The key name is frozen: pods of the previous release read and write the same entries during a rolling deploy.
export class AccountRecoveryTokenCache implements TAccountRecoveryTokenCache {
  constructor(private readonly keyStore: TDomainKeyStore) {}

  async claim({
    userId,
    tokenId,
    ttlInSeconds
  }: {
    userId: string;
    tokenId: string;
    ttlInSeconds: number;
  }): Promise<boolean> {
    const claimed = await this.keyStore.setItemWithExpiryNX(
      KeyStorePrefixes.UsedAccountRecoveryToken(userId, tokenId),
      ttlInSeconds,
      "1"
    );
    return Boolean(claimed);
  }
}
