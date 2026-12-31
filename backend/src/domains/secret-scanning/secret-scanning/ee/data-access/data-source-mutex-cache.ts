import { StateConflictError } from "@app/domains/lib/errors";
import type { TDomainKeyStore } from "@app/domains/lib/key-store";
import { logger } from "@app/lib/logger";

import { TDataSourceMutexCache } from "../services/dependencies";

// Frozen: pods of the previous release take the same lock.
const mutexKey = (dataSourceId: string) => `secret-scanning-v2-data-source-mutex-${dataSourceId}`;
const MUTEX_TTL_MS = 60_000;

export class DataSourceMutexCache implements TDataSourceMutexCache {
  constructor(private readonly keyStore: TDomainKeyStore) {}

  async runExclusive<T>(dataSourceId: string, work: () => Promise<T>): Promise<T> {
    let lock: Awaited<ReturnType<TDomainKeyStore["acquireLock"]>>;
    try {
      lock = await this.keyStore.acquireLock([mutexKey(dataSourceId)], MUTEX_TTL_MS);
    } catch (error) {
      throw new StateConflictError({
        message: "This data source is being changed by another request. Wait a moment and try again.",
        cause: error
      });
    }

    try {
      return await work();
    } finally {
      try {
        await lock.release();
      } catch (error) {
        logger.warn(error, `DataSourceMutexCache: failed to release data source lock [dataSourceId=${dataSourceId}]`);
      }
    }
  }
}
