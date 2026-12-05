import type { TDomainKeyStore } from "@app/domains/lib/key-store";
import { KeyStorePrefixes, KeyStoreTtls } from "@app/keystore/keystore";

import { TMfaLockoutCache } from "../services/dependencies";

const UNLOCK_EMAIL_LOCK_MS = 3000;

// Key names and values are frozen: pods of the previous release read and write the same entries during a rolling
// deploy.
export class MfaLockoutCache implements TMfaLockoutCache {
  constructor(private readonly keyStore: TDomainKeyStore) {}

  findStepUpLockoutSeconds(userId: string): Promise<number> {
    return this.keyStore.ttl(KeyStorePrefixes.UserStepUpMfaLockout(userId));
  }

  countStepUpAttempt(userId: string): Promise<number> {
    return this.keyStore.incrementByWithExpiry(
      KeyStorePrefixes.UserStepUpMfaAttempts(userId),
      1,
      KeyStoreTtls.StepUpMfaAttemptWindowInSeconds
    );
  }

  async lockStepUp(userId: string): Promise<void> {
    await this.keyStore.setItemWithExpiry(
      KeyStorePrefixes.UserStepUpMfaLockout(userId),
      KeyStoreTtls.StepUpMfaLockoutInSeconds,
      "1"
    );
    await this.keyStore.deleteItem(KeyStorePrefixes.UserStepUpMfaAttempts(userId));
  }

  async clearStepUp(userId: string): Promise<void> {
    await this.keyStore.deleteItem(KeyStorePrefixes.UserStepUpMfaAttempts(userId));
    await this.keyStore.deleteItem(KeyStorePrefixes.UserStepUpMfaLockout(userId));
  }

  async putRecentAuth(userId: string, tokenVersionId: string, assurance: string): Promise<void> {
    await this.keyStore.setItemWithExpiry(
      KeyStorePrefixes.RecentMfaAuth(userId, tokenVersionId),
      KeyStoreTtls.RecentMfaAuthInSeconds,
      assurance
    );
  }

  findRecentAuth(userId: string, tokenVersionId: string): Promise<string | null> {
    return this.keyStore.getItem(KeyStorePrefixes.RecentMfaAuth(userId, tokenVersionId));
  }

  async deleteRecentAuth(userId: string, tokenVersionId: string): Promise<void> {
    await this.keyStore.deleteItem(KeyStorePrefixes.RecentMfaAuth(userId, tokenVersionId));
  }

  async isUnlockEmailSent(userId: string): Promise<boolean> {
    return Boolean(await this.keyStore.getItem(KeyStorePrefixes.UserMfaUnlockEmailSent(userId)));
  }

  async markUnlockEmailSent(userId: string): Promise<void> {
    await this.keyStore.setItemWithExpiry(
      KeyStorePrefixes.UserMfaUnlockEmailSent(userId),
      KeyStoreTtls.UserMfaUnlockEmailSentInSeconds,
      "1"
    );
  }

  async tryLockUnlockEmail(userId: string): Promise<{ release(): Promise<void> } | null> {
    try {
      const lock = await this.keyStore.acquireLock(
        [KeyStorePrefixes.UserMfaLockoutLock(userId)],
        UNLOCK_EMAIL_LOCK_MS,
        {
          retryCount: 0
        }
      );
      return {
        release: async () => {
          await lock.release();
        }
      };
    } catch {
      return null;
    }
  }
}
