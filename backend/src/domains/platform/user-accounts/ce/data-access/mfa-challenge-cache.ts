import type { TDomainKeyStore } from "@app/domains/lib/key-store";
import { KeyStorePrefixes, KeyStoreTtls } from "@app/keystore/keystore";

import { TMfaChallengeCache } from "../services/dependencies";

// Key names are frozen: pods of the previous release read and write the same entries during a rolling deploy.
export class MfaChallengeCache implements TMfaChallengeCache {
  constructor(private readonly keyStore: TDomainKeyStore) {}

  async putWebAuthnChallenge(userId: string, challenge: string): Promise<void> {
    await this.keyStore.setItemWithExpiry(
      KeyStorePrefixes.WebAuthnChallenge(userId),
      KeyStoreTtls.WebAuthnChallengeInSeconds,
      challenge
    );
  }

  findWebAuthnChallenge(userId: string): Promise<string | null> {
    return this.keyStore.getItem(KeyStorePrefixes.WebAuthnChallenge(userId));
  }

  async deleteWebAuthnChallenge(userId: string): Promise<void> {
    await this.keyStore.deleteItem(KeyStorePrefixes.WebAuthnChallenge(userId));
  }

  async claimTotpCode(userId: string, code: string): Promise<boolean> {
    const claimed = await this.keyStore.setItemWithExpiryNX(
      KeyStorePrefixes.UsedTotpCode(userId, code),
      KeyStoreTtls.UsedTotpCodeInSeconds,
      "1"
    );
    return Boolean(claimed);
  }

  async claimEmailCodeSlot(userId: string): Promise<boolean> {
    const claimed = await this.keyStore.setItemWithExpiryNX(
      KeyStorePrefixes.MfaCodeResendCooldown(userId),
      KeyStoreTtls.MfaCodeResendCooldownInSeconds,
      "1"
    );
    return Boolean(claimed);
  }

  async releaseEmailCodeSlot(userId: string): Promise<void> {
    await this.keyStore.deleteItem(KeyStorePrefixes.MfaCodeResendCooldown(userId));
  }
}
