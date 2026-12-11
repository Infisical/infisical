import type { TDomainKeyStore } from "@app/domains/lib/key-store";
import { KeyStorePrefixes } from "@app/keystore/keystore";

import { TEmailSignupOtp, TEmailSignupOtpCache } from "../services/dependencies";

const LOCK_DURATION_MS = 5000;

// Key names are frozen: pods of the previous release read and write the same entries during a rolling deploy.
export class EmailSignupOtpCache implements TEmailSignupOtpCache {
  constructor(private readonly keyStore: TDomainKeyStore) {}

  async put(emailHash: string, otp: TEmailSignupOtp, ttlInSeconds: number): Promise<void> {
    await this.keyStore.setItemWithExpiry(
      KeyStorePrefixes.EmailSignupOtpHash(emailHash),
      ttlInSeconds,
      JSON.stringify(otp)
    );
  }

  async find(emailHash: string): Promise<TEmailSignupOtp | null> {
    const raw = await this.keyStore.getItem(KeyStorePrefixes.EmailSignupOtpHash(emailHash));
    return raw ? (JSON.parse(raw) as TEmailSignupOtp) : null;
  }

  async delete(emailHash: string): Promise<void> {
    await this.keyStore.deleteItem(KeyStorePrefixes.EmailSignupOtpHash(emailHash));
  }

  async withLock<T>(emailHash: string, fn: () => Promise<T>): Promise<T> {
    const lock = await this.keyStore.acquireLock([KeyStorePrefixes.EmailSignupOtpLock(emailHash)], LOCK_DURATION_MS);
    try {
      return await fn();
    } finally {
      await lock.release();
    }
  }
}
