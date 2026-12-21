import { ReadFrom } from "@app/domains/lib/data-access";
import { logger } from "@app/lib/logger";

import { LiveRootKeys } from "../../models/live-root-keys";
import { RootKeyCiphertextUndecryptableError } from "../../models/root-key-ciphertext-undecryptable-error";
import { RootKeyRing } from "../../models/root-key-ring";
import { TKmsCoreStores } from "../dependencies";
import { RootKeyWrappings } from "./root-key-wrappings";

export type TRootKeyReloadStores = Pick<TKmsCoreStores, "rootKeyConfigStore">;

// Loads a root key another pod promoted after this one booted, the first time this pod meets a value written with it,
// so the request waits instead of failing. Concurrent misses share one load. 
export class RootKeyReloader {
  private onOwnConnection: Promise<void> | null = null;

  private onTransaction: Promise<void> | null = null;

  constructor(
    private readonly rootKeys: LiveRootKeys,
    private readonly stores: TRootKeyReloadStores,
    private readonly rootKeyWrappings: RootKeyWrappings
  ) {}

  // Runs `op`, and when it fails on a root key newer than any this pod holds, loads it and runs `op` once more, so
  // `op` must only read. `transactionStores` are the caller's when `op` runs inside its transaction.
  async retrying<T>(op: () => T | Promise<T>, transactionStores?: TRootKeyReloadStores): Promise<T> {
    try {
      return await op();
    } catch (err) {
      if (!(err instanceof RootKeyCiphertextUndecryptableError)) throw err;
      // Another miss may have loaded it since `op` failed.
      const loadedSince = err.missingVersions.some((version) => this.rootKeys.has(version));
      const newer = err.missingVersions.some((version) => version > this.rootKeys.newestVersion);
      if (!loadedSince && !newer) throw err;
      if (!loadedSince) await this.reload(transactionStores);
      return op();
    }
  }

  private reload(transactionStores?: TRootKeyReloadStores): Promise<void> {
    if (transactionStores) {
      this.onTransaction ??= this.load(transactionStores).finally(() => {
        this.onTransaction = null;
      });
      return this.onTransaction;
    }
    // A caller outside a transaction holds no connection, so it can wait on either load.
    if (this.onTransaction) return this.onTransaction;
    this.onOwnConnection ??= this.load().finally(() => {
      this.onOwnConnection = null;
    });
    return this.onOwnConnection;
  }

  // A version that still does not open stays missing, and the retried call fails with the original error.
  private async load(transactionStores?: TRootKeyReloadStores): Promise<void> {
    const ring = await this.readRing(transactionStores);
    for (const version of ring.liveVersions()) {
      if (!this.rootKeys.has(version)) {
        // eslint-disable-next-line no-await-in-loop -- one per root key promoted since boot, each an HSM round trip under HSM
        const unwrapped = await this.rootKeyWrappings.unwrapFirst(ring.resolutionOrderFor(version));
        if (unwrapped.rootKey) {
          this.rootKeys.admit(version, unwrapped.rootKey);
          logger?.info(`KMS: Loaded root key version ${version}, promoted after this instance started`);
        } else {
          logger?.error(
            { err: unwrapped.errors[0] },
            `KMS: The configured encryption key does not open root key version ${version}, promoted after this instance started`
          );
        }
      }
    }
  }

  // A decryptor made inside a caller's transaction can run after it ends. The caller then holds no connection, so the
  // read falls back to one of its own.
  private async readRing(transactionStores?: TRootKeyReloadStores): Promise<RootKeyRing> {
    if (transactionStores) {
      try {
        return RootKeyRing.of(await transactionStores.rootKeyConfigStore.findAll());
      } catch (err) {
        logger?.warn({ err }, "KMS: Could not read the root keys on the caller's transaction; reading them directly");
      }
    }
    return RootKeyRing.of(await this.stores.rootKeyConfigStore.findAll({ readFrom: ReadFrom.Primary }));
  }
}
