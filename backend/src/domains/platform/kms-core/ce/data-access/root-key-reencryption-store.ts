import { ExternalSystemError } from "@app/domains/lib/errors";
import type { TDomainKeyStore } from "@app/domains/lib/key-store";
import { logger } from "@app/lib/logger";

import { RootKeyReencryption, TRootKeyReencryptionRecord } from "../models/root-key-reencryption";
import { TRootKeyReencryptionStore, TRunLockResult } from "../services/dependencies";

export const ROOT_KEY_REENCRYPTION_KEY = "kms-root-key-reencryption";
const RUN_LOCK_KEY = "kms-root-key-reencryption:run-lock";

// Longer than the job's work budget, so a pod that dies mid-run frees the run within a few minutes.
export const ROOT_KEY_REENCRYPTION_RUN_LOCK_TTL_MS = 2 * 60_000;

export class RootKeyReencryptionStore implements TRootKeyReencryptionStore {
  constructor(private readonly keyStore: TDomainKeyStore) {}

  async find(): Promise<RootKeyReencryption | null> {
    let raw: string | null;
    try {
      raw = await this.keyStore.getItemPrimary(ROOT_KEY_REENCRYPTION_KEY);
    } catch (error) {
      throw new ExternalSystemError({
        message: "Failed to read the root key re-encryption progress from Redis. Retry the request.",
        cause: error
      });
    }
    return raw ? RootKeyReencryption.restore(JSON.parse(raw) as TRootKeyReencryptionRecord) : null;
  }

  async save(reencryption: RootKeyReencryption): Promise<void> {
    try {
      await this.keyStore.setItem(ROOT_KEY_REENCRYPTION_KEY, JSON.stringify(reencryption.toJSON()));
    } catch (error) {
      throw new ExternalSystemError({
        message: "Failed to save the root key re-encryption progress to Redis. Retry the request.",
        cause: error
      });
    }
  }

  async whileHoldingRunLock<T>(work: () => Promise<T>): Promise<TRunLockResult<T>> {
    let lock;
    try {
      lock = await this.keyStore.acquireLock([RUN_LOCK_KEY], ROOT_KEY_REENCRYPTION_RUN_LOCK_TTL_MS, { retryCount: 0 });
    } catch {
      return { held: false };
    }
    try {
      return { held: true, result: await work() };
    } finally {
      await lock.release().catch((error: unknown) => {
        logger.warn(error, "KMS: failed to release the root key re-encryption run lock; it expires on its own");
      });
    }
  }
}
