import { ReadFrom } from "@app/domains/lib/data-access";
import {
  EntityNotFoundError,
  ExternalSystemError,
  RuleViolationError,
  StateConflictError
} from "@app/domains/lib/errors";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import { delay } from "@app/lib/delay";
import { logger } from "@app/lib/logger";

import { LiveRootKeys } from "../../models/live-root-keys";
import { RootKeyCiphertextUndecryptableError } from "../../models/root-key-ciphertext-undecryptable-error";
import {
  RootKeyReencryption,
  TRootKeyReencryptionBatch,
  TRootKeyReencryptionTable
} from "../../models/root-key-reencryption";
import { RootKeyRing, TRootKeyGeneration } from "../../models/root-key-ring";
import {
  TKmsCoreStores,
  TRootKeyReencryptionQueue,
  TRootKeyReencryptionStore,
  TRootKeyReencryptor,
  TRootKeyValueRow,
  TRootKeyValues
} from "../dependencies";
import { RootKeyReencryptors } from "../root-key/root-key-reencryptors";

export const ROOT_KEY_REENCRYPTION_BATCH_SIZE = 50;
// Well inside the run lock's TTL, so the lock is released and taken again long before it could expire mid-run.
export const ROOT_KEY_REENCRYPTION_TICK_BUDGET_MS = 45_000;
// Longer than the run lock's TTL. A pod killed mid-tick leaves the lock held until then, and the stalled checker hands
// its job to another pod well before that. Failing those attempts would use them up while no pod can work on the run,
// and leave it stopped with no lastError for the admin to act on.
export const ROOT_KEY_REENCRYPTION_RUN_LOCK_WAIT_MS = 3 * 60_000;
const ROOT_KEY_REENCRYPTION_RUN_LOCK_POLL_MS = 5_000;

export enum RootKeyReencryptionTick {
  Idle = "idle",
  // The tick used its budget and the run has more to do.
  MoreWork = "more-work",
  // This pod writes with another root key, so it must not work on the run.
  Blocked = "blocked",
  // Another pod holds the run lock, or one that was killed left it behind.
  RunLockHeld = "run-lock-held",
  // A batch failed; the run records the error, and a retry continues from the last saved batch.
  Failed = "failed"
}

const NO_RUN = { progress: 0, startedAt: null, completedAt: null, lastError: null };

export enum RootKeyReencryptionProgressStatus {
  // No root key is retiring, so nothing needs re-encrypting.
  Idle = "idle",
  // A root key is retiring and no admin has started re-encryption for it yet.
  NotStarted = "not_started",
  InProgress = "in_progress",
  // Every value is on the write key, so the retiring key can be retired.
  Complete = "complete"
}

export type TRootKeyReencryptionProgress = {
  status: RootKeyReencryptionProgressStatus;
  fromVersion: number | null;
  toVersion: number | null;
  // Approximate percentage of values walked; 100 only once the run is complete.
  progress: number;
  startedAt: Date | null;
  completedAt: Date | null;
  // Why the run stopped, readable by an admin; cleared by the next batch that succeeds.
  lastError: string | null;
};

export type TRootKeyReencryptionService = Pick<RootKeyReencryptionService, "start" | "getProgress" | "retireRootKey">;

type TRowCounts = Pick<TRootKeyReencryptionBatch, "rowsOnOldKey" | "rowsReencrypted" | "valuesUnreadable">;

// Moves every value stored under the retiring root key to the write key. The position is saved
// after every batch, so a retry, another pod or a later start continues from it and redoes at most one batch.
export class RootKeyReencryptionService {
  constructor(
    private readonly transactionRunner: TTransactionRunner<TKmsCoreStores>,
    private readonly reencryptors: RootKeyReencryptors,
    private readonly rootKeys: LiveRootKeys,
    private readonly stores: Pick<TKmsCoreStores, "rootKeyConfigStore">,
    private readonly store: TRootKeyReencryptionStore,
    private readonly queue: TRootKeyReencryptionQueue,
    private readonly now: () => Date = () => new Date(),
    private readonly wait: (ms: number) => Promise<void> = delay
  ) {}

  async start(): Promise<RootKeyReencryption> {
    const { fromVersion, toVersion } = await this.versionsToReencrypt();

    const existing = await this.store.find();
    if (existing?.isFor(fromVersion, toVersion)) return this.resume(existing);

    const locked = await this.store.whileHoldingRunLock(() => this.findOrCreateRun(fromVersion, toVersion));
    if (!locked.held) {
      throw new StateConflictError({
        message: "Another instance is starting root key re-encryption. Check its progress in a minute."
      });
    }
    const { reencryption, created } = locked.result;
    if (!created) return this.resume(reencryption);

    logger.info(`KMS: root key re-encryption started [fromVersion=${fromVersion}] [toVersion=${toVersion}]`);
    if (reencryption.isRunning) await this.enqueue(reencryption);
    return reencryption;
  }

  find(): Promise<RootKeyReencryption | null> {
    return this.store.find();
  }

  // The run for the key retiring now. A run kept from an earlier rotation is not reported.
  async getProgress(): Promise<TRootKeyReencryptionProgress> {
    const ring = await this.readRing();
    const fromVersion = ring.retiringRootKeyVersion;
    if (fromVersion === null) {
      return { ...NO_RUN, status: RootKeyReencryptionProgressStatus.Idle, fromVersion: null, toVersion: null };
    }
    const toVersion = ring.writeVersion();
    const reencryption = await this.store.find();
    if (!reencryption?.isFor(fromVersion, toVersion)) {
      return { ...NO_RUN, status: RootKeyReencryptionProgressStatus.NotStarted, fromVersion, toVersion };
    }
    return {
      status: reencryption.isComplete
        ? RootKeyReencryptionProgressStatus.Complete
        : RootKeyReencryptionProgressStatus.InProgress,
      fromVersion,
      toVersion,
      progress: reencryption.percentComplete,
      startedAt: reencryption.startedAt,
      completedAt: reencryption.completedAt,
      lastError: reencryption.lastError
    };
  }

  // Allowed only once the run for this key has confirmed every table: nothing else proves no value still needs it.
  async retireRootKey(version: number): Promise<TRootKeyGeneration> {
    const ring = await this.readRing();
    if (!ring.generations().some((generation) => generation.version === version)) {
      throw new EntityNotFoundError({ message: `No root key version ${version} exists on this instance.` });
    }
    if (ring.retiringRootKeyVersion !== version) {
      throw new RuleViolationError({
        message: `Root key version ${version} is not retiring, so it cannot be retired. Only the root key a rotation replaced can be retired, once re-encryption is complete.`
      });
    }
    const toVersion = ring.writeVersion();
    const reencryption = await this.store.find();
    if (!reencryption?.isFor(version, toVersion) || !reencryption.isComplete) {
      throw new RuleViolationError({
        message: `Values encrypted with root key version ${version} may still be stored. Start re-encryption and wait until it is complete, then retire the key.`
      });
    }

    const now = this.now();
    await this.transactionRunner.run(async ({ stores }) => {
      await stores.locks.rootKey();
      const retired = RootKeyRing.of(await stores.rootKeyConfigStore.findAll()).retireRootKey(version, now);
      if (!retired) {
        throw new StateConflictError({ message: `Root key version ${version} was retired by another request.` });
      }
      for (const row of retired) {
        // eslint-disable-next-line no-await-in-loop
        await stores.rootKeyConfigStore.save(row);
      }
    });
    logger.info(`KMS: retired root key [version=${version}] [writeVersion=${toVersion}]`);
    return (await this.readRing())
      .generations()
      .find((generation) => generation.version === version) as TRootKeyGeneration;
  }

  async runUntilComplete(): Promise<void> {
    let outcome = await this.tickOnceRunIsFree();
    while (outcome === RootKeyReencryptionTick.MoreWork) {
      // eslint-disable-next-line no-await-in-loop
      outcome = await this.tickOnceRunIsFree();
    }
    if (outcome !== RootKeyReencryptionTick.Idle) {
      throw new Error(`Root key re-encryption stopped before the run was complete [outcome=${outcome}]`);
    }
  }

  // This is a slow retry mechanism, so on pod failure the next pod will slowly wait for the lock release, to pick-up the run.
  // BullMQ default retrying is too fast, and will fail the job since a redis lock is involved here.
  private async tickOnceRunIsFree(): Promise<RootKeyReencryptionTick> {
    const pollBudget = Math.ceil(ROOT_KEY_REENCRYPTION_RUN_LOCK_WAIT_MS / ROOT_KEY_REENCRYPTION_RUN_LOCK_POLL_MS);
    for (let poll = 0; ; poll += 1) {
      // eslint-disable-next-line no-await-in-loop
      const outcome = await this.tick();
      if (outcome !== RootKeyReencryptionTick.RunLockHeld || poll >= pollBudget) return outcome;
      // eslint-disable-next-line no-await-in-loop
      await this.wait(ROOT_KEY_REENCRYPTION_RUN_LOCK_POLL_MS);
    }
  }

  // One slice of the run, so the run lock is held for the budget at most and never for the whole run.
  async tick(): Promise<RootKeyReencryptionTick> {
    const locked = await this.store.whileHoldingRunLock(() => this.workUntilDeadline());
    return locked.held ? locked.result : RootKeyReencryptionTick.RunLockHeld;
  }

  // Reads the primary: a lagging replica could miss a promotion or a retirement.
  private async readRing(): Promise<RootKeyRing> {
    return RootKeyRing.of(await this.stores.rootKeyConfigStore.findAll({ readFrom: ReadFrom.Primary }));
  }

  // The retiring version is the one to move away from; the write version is the one every pod must already use.
  private async versionsToReencrypt(): Promise<{ fromVersion: number; toVersion: number }> {
    const ring = await this.readRing();
    const fromVersion = ring.retiringRootKeyVersion;
    if (fromVersion === null) {
      throw new RuleViolationError({
        message: "No root key is retiring, so there is nothing to re-encrypt. Rotate the root key first."
      });
    }
    const toVersion = ring.writeVersion();
    if (this.rootKeys.writeVersion !== toVersion) {
      throw new RuleViolationError({
        message: `This instance still encrypts with root key version ${this.rootKeys.writeVersion}. Finish restarting every instance so they all encrypt with root key version ${toVersion}, then start re-encryption.`
      });
    }
    return { fromVersion, toVersion };
  }

  // Runs under the lock, and reads the run again: another admin may have started it since the check outside the lock.
  private async findOrCreateRun(
    fromVersion: number,
    toVersion: number
  ): Promise<{ reencryption: RootKeyReencryption; created: boolean }> {
    const existing = await this.store.find();
    if (existing?.isFor(fromVersion, toVersion)) return { reencryption: existing, created: false };

    const tables: { table: string; rowsAtStart: number }[] = [];
    for (const reencryptor of this.reencryptors.list()) {
      // eslint-disable-next-line no-await-in-loop
      tables.push({ table: reencryptor.table, rowsAtStart: await reencryptor.count() });
    }
    const reencryption = RootKeyReencryption.start({ fromVersion, toVersion, tables, now: this.now() });
    await this.store.save(reencryption);
    return { reencryption, created: true };
  }

  // A run whose job was lost (its attempts ran out, or queueing it failed) continues from its saved position. The
  // job id makes this a no-op while the job is still queued or running.
  private async resume(reencryption: RootKeyReencryption): Promise<RootKeyReencryption> {
    if (reencryption.isComplete) {
      throw new StateConflictError({
        message: `Every value is already re-encrypted with root key version ${reencryption.toVersion}.`
      });
    }
    await this.enqueue(reencryption);
    return reencryption;
  }

  private async enqueue(reencryption: RootKeyReencryption): Promise<void> {
    try {
      await this.queue.enqueue({ fromVersion: reencryption.fromVersion, toVersion: reencryption.toVersion });
    } catch (error) {
      const message = "Failed to queue root key re-encryption. Start re-encryption again to continue.";
      await this.recordQueueFailure(message);
      throw new ExternalSystemError({ message, cause: error });
    }
  }

  // Without this the saved run reads as in progress with nothing wrong, and the Server Console offers no way to
  // start it again.
  private async recordQueueFailure(message: string): Promise<void> {
    await this.store
      .whileHoldingRunLock(async () => {
        const reencryption = await this.store.find();
        if (!reencryption?.isRunning) return;
        reencryption.recordError(message);
        await this.saveError(reencryption);
      })
      .catch((error: unknown) => {
        logger.error(error, "KMS: failed to record that root key re-encryption could not be queued");
      });
  }

  // Runs under the lock, and reads the run again: the pod that held the lock before saved a newer position.
  private async workUntilDeadline(): Promise<RootKeyReencryptionTick> {
    const reencryption = await this.store.find();
    if (!reencryption?.isRunning) return RootKeyReencryptionTick.Idle;
    if (reencryption.toVersion !== this.rootKeys.writeVersion) {
      logger.warn(
        `KMS: skipped root key re-encryption on an instance that encrypts with root key version ${this.rootKeys.writeVersion}, not ${reencryption.toVersion}; restart it`
      );
      // Recorded so the admin sees why the run stopped once the queue gives up on it.
      reencryption.recordError(
        `An instance that still encrypts with root key version ${this.rootKeys.writeVersion} picked up re-encryption, so it stopped. Restart every instance so they all encrypt with root key version ${reencryption.toVersion}, then start re-encryption again.`
      );
      await this.saveError(reencryption);
      return RootKeyReencryptionTick.Blocked;
    }

    const deadline = this.now().getTime() + ROOT_KEY_REENCRYPTION_TICK_BUDGET_MS;
    // No current table means every table is complete, and so is the run.
    let table = reencryption.currentTable();
    while (table && this.now().getTime() < deadline) {
      try {
        // eslint-disable-next-line no-await-in-loop
        await this.reencryptNextBatch(reencryption, table);
        // eslint-disable-next-line no-await-in-loop
        await this.store.save(reencryption);
      } catch (error) {
        // eslint-disable-next-line no-await-in-loop
        await this.recordFailure(reencryption, table.table, error);
        return RootKeyReencryptionTick.Failed;
      }
      table = reencryption.currentTable();
    }

    if (table) return RootKeyReencryptionTick.MoreWork;
    logger.info(
      `KMS: root key re-encryption complete [fromVersion=${reencryption.fromVersion}] [toVersion=${reencryption.toVersion}]`
    );
    return RootKeyReencryptionTick.Idle;
  }

  // Re-encrypts the rows after the table's position and records the batch. A short batch is the end of a pass.
  private async reencryptNextBatch(
    reencryption: RootKeyReencryption,
    table: Readonly<TRootKeyReencryptionTable>
  ): Promise<void> {
    const reencryptor = this.reencryptors.find(table.table);
    if (!reencryptor) {
      throw new Error(`No root key re-encryptor is registered for ${table.table} on this instance`);
    }
    const rows = await reencryptor.findAfter(table.lastRowProcessed, ROOT_KEY_REENCRYPTION_BATCH_SIZE);
    const counts = await this.reencryptRows(reencryptor, rows);
    reencryption.recordBatch(table.table, {
      lastRowProcessed: rows.at(-1)?.cursor ?? table.lastRowProcessed,
      rowsChecked: rows.length,
      ...counts
    });

    if (rows.length < ROOT_KEY_REENCRYPTION_BATCH_SIZE) {
      // Read before finishPass, which resets them when the table is walked again.
      const { passNumber, rowsOnOldKey } = table;
      reencryption.finishPass(table.table, this.now());
      logger.info(
        `KMS: root key re-encryption finished pass ${passNumber} of ${table.table} [rowsOnOldKey=${rowsOnOldKey}] [${rowsOnOldKey === 0 ? "complete" : "walking again"}]`
      );
    }
  }

  private async reencryptRows(reencryptor: TRootKeyReencryptor, rows: TRootKeyValueRow[]): Promise<TRowCounts> {
    const counts: TRowCounts = { rowsOnOldKey: 0, rowsReencrypted: 0, valuesUnreadable: 0 };
    for (const row of rows) {
      const { current, next, valuesUnreadable } = this.resealOldValues(reencryptor.table, row);
      counts.valuesUnreadable += valuesUnreadable;
      if (Object.keys(next).length > 0) {
        counts.rowsOnOldKey += 1;
        // A save that finds the row changed leaves the request's value, which the next pass checks.
        // eslint-disable-next-line no-await-in-loop
        if (await reencryptor.saveIfUnchanged(row.id, current, next)) counts.rowsReencrypted += 1;
      }
    }
    return counts;
  }

  // The row's values still on an older root key: as stored (current) and resealed with the write key (next). A value
  // no root key opens is left as it is and counted, so one damaged value never stops the run.
  private resealOldValues(
    table: string,
    row: TRootKeyValueRow
  ): { current: TRootKeyValues; next: TRootKeyValues; valuesUnreadable: number } {
    const current: TRootKeyValues = {};
    const next: TRootKeyValues = {};
    let valuesUnreadable = 0;
    const oldValues = Object.entries(row.values).filter(([, value]) => !this.rootKeys.isOnWriteKey(value));
    for (const [column, value] of oldValues) {
      try {
        next[column] = this.rootKeys.reseal(value);
        current[column] = value;
      } catch (error) {
        if (!(error instanceof RootKeyCiphertextUndecryptableError)) throw error;
        valuesUnreadable += 1;
        logger.warn(
          `KMS: root key re-encryption left a value no root key opens [table=${table}] [id=${row.id}] [column=${column}]`
        );
      }
    }
    return { current, next, valuesUnreadable };
  }

  private async recordFailure(reencryption: RootKeyReencryption, tableName: string, error: unknown): Promise<void> {
    logger.error(
      error,
      `KMS: root key re-encryption failed [table=${tableName}]; a retry continues from the last saved batch`
    );
    // Shown to admins, so never a raw database message.
    reencryption.recordError(
      `Re-encrypting ${tableName} failed. It is retried from the last saved batch; if it stays stopped, start re-encryption again. The server logs have the details.`
    );
    await this.saveError(reencryption);
  }

  private async saveError(reencryption: RootKeyReencryption): Promise<void> {
    await this.store.save(reencryption).catch((saveError: unknown) => {
      logger.error(saveError, "KMS: failed to record the root key re-encryption error");
    });
  }
}
