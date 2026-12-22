import {
  EntityNotFoundError,
  ExternalSystemError,
  RuleViolationError,
  StateConflictError
} from "@app/domains/lib/errors";
import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";

import {
  ROOT_KEY_REENCRYPTION_RUN_LOCK_TTL_MS,
  RootKeyReencryptionStore
} from "../../data-access/root-key-reencryption-store";
import { LiveRootKeys } from "../../models/live-root-keys";
import { InternalRootKeyStatus } from "../../models/root-key-config";
import { RootKeyRing } from "../../models/root-key-ring";
import { InMemoryRootKeyValueTable } from "../../testing/in-memory-root-key-value-table";
import {
  bootRootKeyService,
  loadRootKeyWith,
  rootKeyTestEnv,
  rootKeyWrappingsFor
} from "../../testing/root-key-fixture";
import { TRootKeyReencryptionQueue, TRootKeyValueRow } from "../dependencies";
import { RootKeyReencryptors } from "../root-key/root-key-reencryptors";
import {
  ROOT_KEY_REENCRYPTION_BATCH_SIZE,
  RootKeyReencryptionProgressStatus,
  RootKeyReencryptionService,
  RootKeyReencryptionTick
} from "./service";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

const START = new Date("2026-12-21T10:00:00.000Z").getTime();
const ROWS = 120;

const idFor = (index: number) => `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`;
const plainFor = (id: string) => Buffer.from(`material ${id}`);

// A table that lets a test act between the job's read and its save, as a request would.
class ObservedTable extends InMemoryRootKeyValueTable {
  readonly hooks: { afterFind: (rows: TRootKeyValueRow[]) => void } = { afterFind: () => undefined };

  async findAfter(cursor: string | null, limit: number) {
    const rows = await super.findAfter(cursor, limit);
    this.hooks.afterFind(rows);
    return rows;
  }
}

const recordingQueue = () => {
  const queue = {
    enqueued: [] as { fromVersion: number; toVersion: number }[],
    failing: false,
    enqueue: (run: { fromVersion: number; toVersion: number }): Promise<void> => {
      if (queue.failing) return Promise.reject(new Error("redis unreachable"));
      queue.enqueued.push(run);
      return Promise.resolve();
    }
  } satisfies TRootKeyReencryptionQueue & Record<string, unknown>;
  return queue;
};

// Boots on root key 1, writes the rows with it, stages root key 2, then boots again: root key 2 is active and root
// key 1 retiring, as after the rolling deploy that follows a rotation.
const afterRotation = async ({
  rotate = true,
  otherTables = []
}: { rotate?: boolean; otherTables?: InMemoryRootKeyValueTable[] } = {}) => {
  const { memory, service, rootKey: beforeRotation } = await bootRootKeyService();
  const table = new ObservedTable("internal_kms", ["encryptedKey"]);
  for (let index = 0; index < ROWS; index += 1) {
    const id = idFor(index);
    table.insert(id, { encryptedKey: beforeRotation.encrypt(plainFor(id)) });
  }
  let rootKeys = beforeRotation;
  if (rotate) {
    await service.createRootKeyRotation();
    const env = rootKeyTestEnv();
    rootKeys = await loadRootKeyWith({
      transactionRunner: memory.transactionRunner,
      stores: memory.stores,
      env,
      rootKeyWrappings: rootKeyWrappingsFor(env)
    });
  }
  const reencryptors = new RootKeyReencryptors();
  reencryptors.register(table);
  otherTables.forEach((other) => reencryptors.register(other));
  reencryptors.seal();
  const keyStore = new InMemoryKeyStore();
  const store = new RootKeyReencryptionStore(keyStore);
  const clock = { calls: 0, step: 0 };
  const now = () => {
    const at = new Date(START + clock.calls * clock.step);
    clock.calls += 1;
    return at;
  };
  const queue = recordingQueue();
  const reencryptionServiceOn = (keys: LiveRootKeys, wait?: (ms: number) => Promise<void>) =>
    new RootKeyReencryptionService(
      memory.transactionRunner,
      reencryptors,
      keys,
      memory.stores,
      store,
      queue,
      now,
      wait
    );
  return {
    memory,
    rootKeyService: service,
    table,
    rootKeys,
    beforeRotation,
    store,
    queue,
    clock,
    reencryptionService: reencryptionServiceOn(rootKeys),
    reencryptionServiceOn
  };
};

const onWriteKey = (table: InMemoryRootKeyValueTable, rootKeys: LiveRootKeys) =>
  Array.from({ length: ROWS }, (_, index) => idFor(index)).filter((id) =>
    rootKeys.isOnWriteKey(table.read(id, "encryptedKey") as Buffer)
  ).length;

describe("RootKeyReencryptionService.start", () => {
  test("should record a run from the retiring root key to the write key, with each table's row count", async () => {
    // Setup
    const { reencryptionService, queue } = await afterRotation();

    // Action
    const started = await reencryptionService.start();

    // Assert
    expect(started.toJSON()).toMatchObject({
      fromVersion: 1,
      toVersion: 2,
      status: "running",
      tables: [{ table: "internal_kms", rowsAtStart: ROWS, lastRowProcessed: null, passNumber: 1 }]
    });
    expect((await reencryptionService.find())?.toJSON()).toEqual(started.toJSON());
    expect(queue.enqueued).toEqual([{ fromVersion: 1, toVersion: 2 }]);
  });

  test("should record the run and ask the admin to start again when queueing it fails", async () => {
    // Setup
    const { reencryptionService, queue } = await afterRotation();
    queue.failing = true;

    // Action
    const result = reencryptionService.start();

    // Assert
    await expect(result).rejects.toThrow(ExternalSystemError);
    await expect(result).rejects.toThrow(
      "Failed to queue root key re-encryption. Start re-encryption again to continue."
    );
    expect((await reencryptionService.find())?.isRunning).toBe(true);
    expect((await reencryptionService.getProgress()).lastError).toBe(
      "Failed to queue root key re-encryption. Start re-encryption again to continue."
    );
  });

  test("should clear the queueing error once the run is started again and a batch succeeds", async () => {
    // Setup
    const { reencryptionService, queue } = await afterRotation();
    queue.failing = true;
    await reencryptionService.start().catch(() => undefined);
    queue.failing = false;

    // Action
    await reencryptionService.start();
    await reencryptionService.tick();

    // Assert
    expect(queue.enqueued).toEqual([{ fromVersion: 1, toVersion: 2 }]);
    expect((await reencryptionService.getProgress()).lastError).toBeNull();
  });

  test("should refuse when no root key is retiring", async () => {
    // Setup
    const { reencryptionService } = await afterRotation({ rotate: false });

    // Action
    const result = reencryptionService.start();

    // Assert
    await expect(result).rejects.toThrow(RuleViolationError);
    await expect(result).rejects.toThrow("No root key is retiring");
  });

  test("should refuse on an instance that still encrypts with the retiring root key", async () => {
    // Setup
    const { reencryptionServiceOn, beforeRotation } = await afterRotation();

    // Action
    const result = reencryptionServiceOn(beforeRotation).start();

    // Assert
    await expect(result).rejects.toThrow(RuleViolationError);
    await expect(result).rejects.toThrow("This instance still encrypts with root key version 1");
  });

  test("should queue an unfinished run again from its saved position instead of starting over", async () => {
    // Setup
    const { reencryptionService, queue, clock } = await afterRotation();
    clock.step = 30_000;
    await reencryptionService.start();
    await reencryptionService.tick();
    const stopped = (await reencryptionService.find())?.toJSON();
    queue.enqueued.length = 0;

    // Action
    const resumed = await reencryptionService.start();

    // Assert
    expect(stopped?.tables[0].lastRowProcessed).not.toBeNull();
    expect(resumed.toJSON()).toEqual(stopped);
    expect((await reencryptionService.find())?.toJSON()).toEqual(stopped);
    expect(queue.enqueued).toEqual([{ fromVersion: 1, toVersion: 2 }]);
  });

  test("should resume a run even while a killed instance's run lock has not expired", async () => {
    // Setup
    const { reencryptionService, queue, store } = await afterRotation();
    await reencryptionService.start();
    queue.enqueued.length = 0;

    // Action
    await store.whileHoldingRunLock(async () => {
      await reencryptionService.start();
    });

    // Assert
    expect(queue.enqueued).toEqual([{ fromVersion: 1, toVersion: 2 }]);
  });

  test("should refuse to start once the run is complete", async () => {
    // Setup
    const { reencryptionService, queue } = await afterRotation();
    await reencryptionService.start();
    await reencryptionService.tick();
    queue.enqueued.length = 0;

    // Action
    const result = reencryptionService.start();

    // Assert
    await expect(result).rejects.toThrow(StateConflictError);
    await expect(result).rejects.toThrow("Every value is already re-encrypted with root key version 2.");
    expect(queue.enqueued).toEqual([]);
  });
});

describe("RootKeyReencryptionService.tick", () => {
  test("should do nothing until an admin starts a run", async () => {
    // Setup
    const { reencryptionService, table, rootKeys } = await afterRotation();

    // Action
    const outcome = await reencryptionService.tick();

    // Assert
    expect(outcome).toBe(RootKeyReencryptionTick.Idle);
    expect(onWriteKey(table, rootKeys)).toBe(0);
    expect(await reencryptionService.find()).toBeNull();
  });

  test("should move every value to the write key, then confirm the table with a pass that finds nothing", async () => {
    // Setup
    const { reencryptionService, table, rootKeys } = await afterRotation();
    await reencryptionService.start();

    // Action
    const outcome = await reencryptionService.tick();

    // Assert
    expect(outcome).toBe(RootKeyReencryptionTick.Idle);
    expect(onWriteKey(table, rootKeys)).toBe(ROWS);
    const id = idFor(7);
    expect(rootKeys.decrypt(table.read(id, "encryptedKey") as Buffer)).toEqual(plainFor(id));
    expect((await reencryptionService.find())?.toJSON()).toMatchObject({
      status: "complete",
      lastError: null,
      tables: [{ passNumber: 2, rowsChecked: ROWS, rowsOnOldKey: 0, rowsReencrypted: ROWS, valuesUnreadable: 0 }]
    });
  });

  test("should catch a value written with the old root key behind the cursor in the next pass", async () => {
    // Setup
    const { reencryptionService, table, rootKeys, beforeRotation } = await afterRotation();
    const behind = "00000000-0000-4000-8000-000000000000";
    let written = false;
    table.hooks.afterFind = () => {
      if (written) return;
      written = true;
      table.insert(behind, { encryptedKey: beforeRotation.encrypt(plainFor(behind)) });
    };
    await reencryptionService.start();

    // Action
    await reencryptionService.tick();

    // Assert
    expect(rootKeys.isOnWriteKey(table.read(behind, "encryptedKey") as Buffer)).toBe(true);
    expect((await reencryptionService.find())?.toJSON()).toMatchObject({
      status: "complete",
      tables: [{ passNumber: 3, rowsReencrypted: ROWS + 1 }]
    });
  });

  test("should keep the value a request wrote between the job's read and its save", async () => {
    // Setup
    const { reencryptionService, table, rootKeys } = await afterRotation();
    const id = idFor(0);
    const fromRequest = rootKeys.encrypt(Buffer.from("written by a request"));
    let written = false;
    table.hooks.afterFind = () => {
      if (written) return;
      written = true;
      table.write(id, "encryptedKey", fromRequest);
    };
    await reencryptionService.start();

    // Action
    await reencryptionService.tick();

    // Assert
    expect(table.read(id, "encryptedKey")).toEqual(fromRequest);
    expect((await reencryptionService.find())?.toJSON()).toMatchObject({
      status: "complete",
      tables: [{ rowsReencrypted: ROWS - 1 }]
    });
  });

  test("should leave a value no root key opens, log it, and still complete", async () => {
    // Setup
    const { reencryptionService, table, rootKeys } = await afterRotation();
    const damaged = idFor(ROWS);
    table.insert(damaged, { encryptedKey: Buffer.alloc(60, 9) });
    await reencryptionService.start();

    // Action
    await reencryptionService.tick();

    // Assert
    expect(table.read(damaged, "encryptedKey")).toEqual(Buffer.alloc(60, 9));
    expect(onWriteKey(table, rootKeys)).toBe(ROWS);
    expect((await reencryptionService.find())?.toJSON()).toMatchObject({
      status: "complete",
      tables: [{ valuesUnreadable: 1 }]
    });
  });

  test("should move each column of a row on its own, then go on to the next table", async () => {
    // Setup
    const totp = new InMemoryRootKeyValueTable("totp_configs", ["encryptedSecret", "encryptedRecoveryCodes"]);
    const { reencryptionService, table, rootKeys, beforeRotation } = await afterRotation({ otherTables: [totp] });
    const [bothOld, oneAlreadyMoved, oneEmpty, oneDamaged] = [idFor(0), idFor(1), idFor(2), idFor(3)];
    const secretOf = (id: string) => beforeRotation.encrypt(plainFor(id));
    const alreadyMoved = rootKeys.encrypt(Buffer.from("written since the rotation"));
    totp.insert(bothOld, {
      encryptedSecret: secretOf(bothOld),
      encryptedRecoveryCodes: beforeRotation.encrypt(Buffer.from("codes"))
    });
    totp.insert(oneAlreadyMoved, { encryptedSecret: secretOf(oneAlreadyMoved), encryptedRecoveryCodes: alreadyMoved });
    totp.insert(oneEmpty, { encryptedSecret: secretOf(oneEmpty), encryptedRecoveryCodes: null });
    totp.insert(oneDamaged, { encryptedSecret: secretOf(oneDamaged), encryptedRecoveryCodes: Buffer.alloc(60, 9) });
    await reencryptionService.start();

    // Action
    await reencryptionService.tick();

    // Assert
    expect(onWriteKey(table, rootKeys)).toBe(ROWS);
    [bothOld, oneAlreadyMoved, oneEmpty, oneDamaged].forEach((id) => {
      const secret = totp.read(id, "encryptedSecret") as Buffer;
      expect(rootKeys.isOnWriteKey(secret)).toBe(true);
      expect(rootKeys.decrypt(secret)).toEqual(plainFor(id));
    });
    const movedCodes = totp.read(bothOld, "encryptedRecoveryCodes") as Buffer;
    expect(rootKeys.isOnWriteKey(movedCodes)).toBe(true);
    expect(rootKeys.decrypt(movedCodes).toString()).toBe("codes");
    expect(totp.read(oneAlreadyMoved, "encryptedRecoveryCodes")).toEqual(alreadyMoved);
    expect(totp.read(oneEmpty, "encryptedRecoveryCodes")).toBeNull();
    expect(totp.read(oneDamaged, "encryptedRecoveryCodes")).toEqual(Buffer.alloc(60, 9));
    expect((await reencryptionService.find())?.toJSON()).toMatchObject({
      status: "complete",
      tables: [
        { table: "internal_kms", rowsReencrypted: ROWS, valuesUnreadable: 0 },
        { table: "totp_configs", rowsReencrypted: 4, valuesUnreadable: 1 }
      ]
    });
  });

  test("should stop at its time budget and let the next tick continue from the saved position", async () => {
    // Setup
    const { reencryptionService, table, rootKeys, clock } = await afterRotation();
    await reencryptionService.start();
    clock.step = 30_000;

    // Action
    const outcome = await reencryptionService.tick();
    const afterFirst = onWriteKey(table, rootKeys);
    const recorded = (await reencryptionService.find())?.toJSON();
    await reencryptionService.tick();

    // Assert
    expect(outcome).toBe(RootKeyReencryptionTick.MoreWork);
    expect(afterFirst).toBe(ROOT_KEY_REENCRYPTION_BATCH_SIZE);
    expect(recorded?.tables[0]).toMatchObject({
      lastRowProcessed: idFor(ROOT_KEY_REENCRYPTION_BATCH_SIZE - 1),
      rowsChecked: ROOT_KEY_REENCRYPTION_BATCH_SIZE
    });
    expect(onWriteKey(table, rootKeys)).toBe(2 * ROOT_KEY_REENCRYPTION_BATCH_SIZE);
  });

  test("should record a failed batch and continue from the last saved one on the next tick", async () => {
    // Setup
    const { reencryptionService, table, rootKeys } = await afterRotation();
    let failed = false;
    table.hooks.afterFind = () => {
      if (failed) return;
      failed = true;
      throw new Error("connection terminated");
    };
    await reencryptionService.start();

    // Action
    const outcome = await reencryptionService.tick();
    const afterFailure = (await reencryptionService.find())?.toJSON();
    await reencryptionService.tick();

    // Assert
    expect(outcome).toBe(RootKeyReencryptionTick.Failed);
    expect(afterFailure).toMatchObject({
      status: "running",
      lastError:
        "Re-encrypting internal_kms failed. It is retried from the last saved batch; if it stays stopped, start re-encryption again. The server logs have the details."
    });
    expect(afterFailure?.tables[0].lastRowProcessed).toBeNull();
    expect(onWriteKey(table, rootKeys)).toBe(ROWS);
    expect((await reencryptionService.find())?.toJSON()).toMatchObject({ status: "complete", lastError: null });
  });

  test("should leave the run to another instance when this one still encrypts with the retiring root key", async () => {
    // Setup
    const { reencryptionService, reencryptionServiceOn, table, rootKeys, beforeRotation } = await afterRotation();
    await reencryptionService.start();

    // Action
    const outcome = await reencryptionServiceOn(beforeRotation).tick();

    // Assert
    expect(outcome).toBe(RootKeyReencryptionTick.Blocked);
    expect(onWriteKey(table, rootKeys)).toBe(0);
    expect((await reencryptionService.find())?.toJSON().tables[0].rowsChecked).toBe(0);
  });

  test("should record why it stopped when an instance on the retiring root key picks up the run", async () => {
    // Setup
    const { reencryptionService, reencryptionServiceOn, beforeRotation } = await afterRotation();
    await reencryptionService.start();

    // Action
    await reencryptionServiceOn(beforeRotation).tick();

    // Assert
    expect((await reencryptionService.find())?.lastError).toBe(
      "An instance that still encrypts with root key version 1 picked up re-encryption, so it stopped. Restart every instance so they all encrypt with root key version 2, then start re-encryption again."
    );
  });

  test("should do nothing while another instance holds the run", async () => {
    // Setup
    const { reencryptionService, store, table, rootKeys } = await afterRotation();
    await reencryptionService.start();

    // Action
    let outcome: RootKeyReencryptionTick | undefined;
    await store.whileHoldingRunLock(async () => {
      outcome = await reencryptionService.tick();
    });

    // Assert
    expect(outcome).toBe(RootKeyReencryptionTick.RunLockHeld);
    expect(onWriteKey(table, rootKeys)).toBe(0);
  });
});

describe("RootKeyReencryptionService.runUntilComplete", () => {
  test("should keep working past one time budget until the run is complete", async () => {
    // Setup
    const { reencryptionService, table, rootKeys, clock } = await afterRotation();
    await reencryptionService.start();
    clock.step = 30_000;

    // Action
    await reencryptionService.runUntilComplete();

    // Assert
    expect(onWriteKey(table, rootKeys)).toBe(ROWS);
    expect((await reencryptionService.find())?.isComplete).toBe(true);
  });

  test("should do nothing when no run was started", async () => {
    // Setup
    const { reencryptionService, table, rootKeys } = await afterRotation();

    // Action
    await reencryptionService.runUntilComplete();

    // Assert
    expect(onWriteKey(table, rootKeys)).toBe(0);
  });

  test("should fail the attempt after a failed batch, and let the retry complete the run", async () => {
    // Setup
    const { reencryptionService, table } = await afterRotation();
    let failed = false;
    table.hooks.afterFind = () => {
      if (failed) return;
      failed = true;
      throw new Error("connection terminated");
    };
    await reencryptionService.start();

    // Action
    const firstAttempt = reencryptionService.runUntilComplete();
    await expect(firstAttempt).rejects.toThrow("Root key re-encryption stopped before the run was complete");
    await reencryptionService.runUntilComplete();

    // Assert
    expect((await reencryptionService.find())?.isComplete).toBe(true);
  });

  test("should fail the attempt on an instance that still encrypts with the retiring root key", async () => {
    // Setup
    const { reencryptionService, reencryptionServiceOn, table, rootKeys, beforeRotation } = await afterRotation();
    await reencryptionService.start();

    // Action
    const result = reencryptionServiceOn(beforeRotation).runUntilComplete();

    // Assert
    await expect(result).rejects.toThrow("Root key re-encryption stopped before the run was complete");
    expect(onWriteKey(table, rootKeys)).toBe(0);
  });

  test("should wait for the run lock a killed instance left behind, then complete the run", async () => {
    // Setup
    const { reencryptionService, reencryptionServiceOn, store, table, rootKeys } = await afterRotation();
    await reencryptionService.start();
    let expireRunLock = () => {};
    const killedInstance = store.whileHoldingRunLock(
      () =>
        new Promise<void>((resolve) => {
          expireRunLock = resolve;
        })
    );
    let waits = 0;
    const takingOver = reencryptionServiceOn(rootKeys, async () => {
      waits += 1;
      if (waits < 3) return;
      expireRunLock();
      await killedInstance;
    });

    // Action
    await takingOver.runUntilComplete();

    // Assert
    expect(waits).toBe(3);
    expect(onWriteKey(table, rootKeys)).toBe(ROWS);
    expect((await reencryptionService.find())?.isComplete).toBe(true);
  });

  test("should fail the attempt only after waiting longer than the run lock can be held", async () => {
    // Setup
    const { reencryptionService, reencryptionServiceOn, store, table, rootKeys } = await afterRotation();
    await reencryptionService.start();
    let waitedMs = 0;
    const blocked = reencryptionServiceOn(rootKeys, async (ms) => {
      waitedMs += ms;
    });

    // Action
    let result: Promise<void> | undefined;
    await store.whileHoldingRunLock(async () => {
      result = blocked.runUntilComplete();
      await result.catch(() => undefined);
    });

    // Assert
    await expect(result).rejects.toThrow("Root key re-encryption stopped before the run was complete");
    expect(waitedMs).toBeGreaterThan(ROOT_KEY_REENCRYPTION_RUN_LOCK_TTL_MS);
    expect(onWriteKey(table, rootKeys)).toBe(0);
  });
});

describe("RootKeyReencryptionService.getProgress", () => {
  test("should report nothing to do when no root key is retiring", async () => {
    // Setup
    const { reencryptionService } = await afterRotation({ rotate: false });

    // Action
    const progress = await reencryptionService.getProgress();

    // Assert
    expect(progress).toEqual({
      status: RootKeyReencryptionProgressStatus.Idle,
      fromVersion: null,
      toVersion: null,
      progress: 0,
      startedAt: null,
      completedAt: null,
      lastError: null
    });
  });

  test("should report a retiring key whose re-encryption no admin has started", async () => {
    // Setup
    const { reencryptionService } = await afterRotation();

    // Action
    const progress = await reencryptionService.getProgress();

    // Assert
    expect(progress).toMatchObject({
      status: RootKeyReencryptionProgressStatus.NotStarted,
      fromVersion: 1,
      toVersion: 2,
      progress: 0
    });
  });

  test("should report how far a run is, then that it is complete", async () => {
    // Setup
    const { reencryptionService, clock } = await afterRotation();
    await reencryptionService.start();
    clock.step = 30_000;
    await reencryptionService.tick();

    // Action
    const running = await reencryptionService.getProgress();
    await reencryptionService.runUntilComplete();
    const complete = await reencryptionService.getProgress();

    // Assert
    expect(running).toMatchObject({
      status: RootKeyReencryptionProgressStatus.InProgress,
      progress: Math.floor((ROOT_KEY_REENCRYPTION_BATCH_SIZE / ROWS) * 100),
      startedAt: new Date(START),
      completedAt: null
    });
    expect(complete).toMatchObject({ status: RootKeyReencryptionProgressStatus.Complete, progress: 100 });
  });
});

describe("RootKeyReencryptionService.retireRootKey", () => {
  const statusOf = async (memory: Awaited<ReturnType<typeof afterRotation>>["memory"], version: number) =>
    RootKeyRing.of(await memory.stores.rootKeyConfigStore.findAll())
      .generations()
      .find((generation) => generation.version === version);

  test("should retire the previous root key once re-encryption is complete", async () => {
    // Setup
    const { reencryptionService, memory } = await afterRotation();
    await reencryptionService.start();
    await reencryptionService.runUntilComplete();

    // Action
    const retired = await reencryptionService.retireRootKey(1);

    // Assert
    expect(retired).toMatchObject({ version: 1, status: InternalRootKeyStatus.Retired });
    expect(retired.retiredAt).toBeInstanceOf(Date);
    expect((await statusOf(memory, 1))?.status).toBe(InternalRootKeyStatus.Retired);
    expect((await statusOf(memory, 2))?.status).toBe(InternalRootKeyStatus.Active);
    expect((await reencryptionService.getProgress()).status).toBe(RootKeyReencryptionProgressStatus.Idle);
  });

  test("should refuse while re-encryption has not started or is still running", async () => {
    // Setup
    const { reencryptionService, memory, clock } = await afterRotation();

    // Action
    const beforeStart = reencryptionService.retireRootKey(1);
    await expect(beforeStart).rejects.toThrow(RuleViolationError);
    await reencryptionService.start();
    clock.step = 30_000;
    await reencryptionService.tick();
    const whileRunning = reencryptionService.retireRootKey(1);

    // Assert
    await expect(whileRunning).rejects.toThrow(
      "Values encrypted with root key version 1 may still be stored. Start re-encryption and wait until it is complete, then retire the key."
    );
    expect((await statusOf(memory, 1))?.status).toBe(InternalRootKeyStatus.Retiring);
  });

  test("should not count a complete run from an earlier rotation for the next key", async () => {
    // Setup
    const { reencryptionService, reencryptionServiceOn, rootKeyService, rootKeys, memory, queue } =
      await afterRotation();
    await reencryptionService.start();
    await reencryptionService.tick();
    // A real run moves this snapshot as well; this fixture registers only internal_kms, and the next boot reads it.
    const legacy = await memory.stores.legacyEncryptionKeyStore.find();
    memory.legacyEncryptionKeyStore.restore({
      id: legacy?.id,
      encryptedKeySnapshot: rootKeys.reseal(legacy?.encryptedKeySnapshot as Buffer)
    });
    await reencryptionService.retireRootKey(1);
    await rootKeyService.createRootKeyRotation();
    const env = rootKeyTestEnv();
    const afterSecondRotation = await loadRootKeyWith({
      transactionRunner: memory.transactionRunner,
      stores: memory.stores,
      env,
      rootKeyWrappings: rootKeyWrappingsFor(env)
    });
    const secondRun = reencryptionServiceOn(afterSecondRotation);
    queue.enqueued.length = 0;

    // Action
    const progress = await secondRun.getProgress();
    const retired = secondRun.retireRootKey(2);
    await retired.catch(() => undefined);
    const started = await secondRun.start();

    // Assert
    expect((await secondRun.find())?.isFor(2, 3)).toBe(true);
    expect(progress).toMatchObject({
      status: RootKeyReencryptionProgressStatus.NotStarted,
      fromVersion: 2,
      toVersion: 3
    });
    await expect(retired).rejects.toThrow(
      "Values encrypted with root key version 2 may still be stored. Start re-encryption and wait until it is complete, then retire the key."
    );
    expect((await statusOf(memory, 2))?.status).toBe(InternalRootKeyStatus.Retiring);
    expect(started.toJSON()).toMatchObject({ fromVersion: 2, toVersion: 3, status: "running" });
    expect(queue.enqueued).toEqual([{ fromVersion: 2, toVersion: 3 }]);
  });

  test("should refuse a key that is not retiring, and one that does not exist", async () => {
    // Setup
    const { reencryptionService } = await afterRotation();
    await reencryptionService.start();
    await reencryptionService.runUntilComplete();

    // Action
    const active = reencryptionService.retireRootKey(2);
    const missing = reencryptionService.retireRootKey(9);

    // Assert
    await expect(active).rejects.toThrow("Root key version 2 is not retiring, so it cannot be retired.");
    await expect(missing).rejects.toThrow(EntityNotFoundError);
  });

  test("should refuse a second retirement of the same key", async () => {
    // Setup
    const { reencryptionService } = await afterRotation();
    await reencryptionService.start();
    await reencryptionService.runUntilComplete();
    await reencryptionService.retireRootKey(1);

    // Action
    const again = reencryptionService.retireRootKey(1);

    // Assert
    await expect(again).rejects.toThrow("Root key version 1 is not retiring");
  });
});
