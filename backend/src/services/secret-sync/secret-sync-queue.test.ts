import { beforeEach, describe, expect, test, vi } from "vitest";

import { FakeAlertLifecycleService } from "@app/domains/platform/alerting/ce/testing/fake-alert-lifecycle-service";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { BadRequestError } from "@app/lib/errors";
import { recordSecretSyncOutcomeMetric, recordSecretSyncStatusChangeMetric } from "@app/lib/telemetry/metrics";
import { QueueJobs, QueueName } from "@app/queue";

import { SecretSync, SecretSyncInitialSyncBehavior } from "./secret-sync-enums";
import { SecretSyncError } from "./secret-sync-errors";
import { SecretSyncFns } from "./secret-sync-fns";
import { secretSyncQueueFactory } from "./secret-sync-queue";
import { buildSyncPayload } from "./secret-sync-recursive-fns";
import { SecretSyncAction } from "./secret-sync-types";

vi.mock("@app/lib/config/env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/config/env")>()),
  getConfig: () => ({ OTEL_TELEMETRY_COLLECTION_ENABLED: false })
}));

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

vi.mock("@app/lib/telemetry/metrics", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/telemetry/metrics")>()),
  recordSecretSyncOutcomeMetric: vi.fn(),
  recordSecretSyncStatusChangeMetric: vi.fn()
}));

vi.mock("@app/services/app-connection/app-connection-fns", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/services/app-connection/app-connection-fns")>()),
  decryptAppConnectionCredentials: vi.fn(async () => ({}))
}));

vi.mock("@app/services/secret-sync/secret-sync-recursive-fns", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/services/secret-sync/secret-sync-recursive-fns")>()),
  buildSyncPayload: vi.fn(async () => ({}))
}));

vi.mock("@app/services/secret-sync/secret-sync-fns", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@app/services/secret-sync/secret-sync-fns")>();
  return {
    ...actual,
    enterpriseSyncCheck: vi.fn(async () => undefined),
    SecretSyncFns: { ...actual.SecretSyncFns, syncSecrets: vi.fn(), getSecrets: vi.fn() }
  };
});

const rawWrites = vi.hoisted(() => ({ createMany: vi.fn(), updateMany: vi.fn() }));
vi.mock("@app/services/secret/secret-fns", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/services/secret/secret-fns")>()),
  createManySecretsRawFnFactory: () => rawWrites.createMany,
  updateManySecretsRawFnFactory: () => rawWrites.updateMany
}));

const ATTEMPTS = 5;
const TX = { isTransaction: true, executionPromise: Promise.resolve() };
// Matches REQUEUE_LIMIT in the queue: at this count a lock failure stops requeueing and fails the sync.
const REQUEUE_LIMIT = 120;
const LAST_SYNCED_AT = new Date("2026-10-01T00:00:00.000Z");

type TSyncState = { lastSyncedAt: Date | null; lastSyncMessage: string | null; lastSyncResult: string | null };
type THandler = (job: unknown) => Promise<void>;

// staleLoad: every attempt loads the sync as it was before the test, standing in for a job that read the row
// before another job for the same sync finished.
const createHarness = (
  initial: TSyncState,
  { lockFails = false, staleLoad = false, lock }: { lockFails?: boolean; staleLoad?: boolean; lock?: unknown } = {}
) => {
  const handlers = new Map<string, THandler>();
  const existingSyncIds = new Set<string>();
  const queueService = {
    start: vi.fn((name: string, fn: THandler) => {
      handlers.set(name, fn);
    }),
    queue: vi.fn<(name: string, job: string, data: unknown, opts: Record<string, unknown>) => Promise<void>>(
      async () => undefined
    )
  };

  const state = {
    id: "sync-1",
    name: "sync",
    destination: SecretSync.Railway,
    projectId: "project-1",
    folderId: "folder-1",
    connectionId: "connection-1",
    connection: { orgId: "org-1", encryptedCredentials: Buffer.from(""), projectId: "project-1" },
    environment: { slug: "dev", name: "Development" },
    folder: { path: "/" },
    syncOptions: { initialSyncBehavior: SecretSyncInitialSyncBehavior.OverwriteDestination },
    destinationConfig: {},
    ...initial
  };
  const snapshot = { ...state };
  const secretSyncDAL = {
    findConnectionId: vi.fn(async () => state.connectionId),
    // Every attempt reloads the sync, as the real handler does.
    findById: vi.fn(async () => (staleLoad ? { ...snapshot } : { ...state })),
    // A conditional UPDATE: only a row still matching the filter is changed and returned.
    update: vi.fn(async (filter: Partial<typeof state>, data: Partial<typeof state>) => {
      const matches = Object.entries(filter).every(([key, value]) => state[key as keyof typeof state] === value);
      return matches ? [Object.assign(state, data)] : [];
    }),
    updateById: vi.fn(async (_id: string, data: Partial<typeof state>) => {
      Object.entries(data).forEach(([key, value]) => {
        if (value !== undefined) Object.assign(state, { [key]: value });
      });
      return { ...state };
    }),
    updateAndReturnIds: vi.fn(async () => [] as string[]),
    findExistingIds: vi.fn(async (ids: string[]) => ids.filter((id) => existingSyncIds.has(id))),
    transaction: vi.fn(async <T>(callback: (tx: unknown) => Promise<T>) => callback(TX))
  };
  const eventEmitter = {
    emit: vi.fn<(events: { type: string; data: Record<string, unknown> }[], tx?: unknown) => Promise<void>>(
      async () => undefined
    )
  };
  const alertLifecycleService = new FakeAlertLifecycleService();

  const projectDAL = { findById: vi.fn(async () => undefined) };
  const secretV2BridgeDAL = { invalidateSecretCacheByProjectId: vi.fn(async () => undefined) };
  const inAppNotificationService = { createUserNotifications: vi.fn(async () => undefined) };

  const queue = secretSyncQueueFactory({
    queueService,
    secretSyncDAL,
    projectDAL,
    secretV2BridgeDAL,
    inAppNotificationService,
    keyStore: {
      acquireLock: vi.fn(async () => {
        if (lockFails) throw new Error("locked");
        return lock ?? { release: vi.fn(async () => undefined) };
      }),
      incrementByAndRefreshExpiryIfUnderLimit: vi.fn(async () => 1),
      decrementByOrDelete: vi.fn(async () => 0)
    },
    kmsDataKeyService: { createCipherPairWithDataKey: vi.fn(async () => ({ decryptor: () => Buffer.from("") })) },
    auditLogService: { createAuditLog: vi.fn(async () => undefined) },
    telemetryService: { sendPostHogEvents: vi.fn(async () => undefined) },
    licenseService: new FakeLicenseService(),
    eventEmitter,
    alertLifecycleService
  } as never);

  const runSync = (attempt: number, data: Record<string, unknown> = {}) =>
    handlers.get(QueueName.AppConnectionSecretSync)!({
      name: QueueJobs.SecretSyncSyncSecrets,
      id: `job-${attempt}`,
      data: { syncId: "sync-1", ...data },
      attemptsStarted: attempt,
      opts: { attempts: ATTEMPTS }
    });

  const runJob = (name: QueueJobs, data: Record<string, unknown> = {}) =>
    handlers.get(QueueName.AppConnectionSecretSync)!({
      name,
      id: "job-1",
      data: { syncId: "sync-1", ...data },
      attemptsStarted: 1,
      opts: { attempts: 1 }
    });

  return {
    state,
    runSync,
    runJob,
    secretV2BridgeDAL,
    secretSyncDAL,
    eventEmitter,
    alertLifecycleService,
    existingSyncIds,
    queueService,
    projectDAL,
    inAppNotificationService,
    queue
  };
};

const syncSecrets = vi.mocked(SecretSyncFns.syncSecrets);
const statusChangeCalls = () => vi.mocked(recordSecretSyncStatusChangeMetric).mock.calls.map(([params]) => params);

const healthy: TSyncState = { lastSyncedAt: LAST_SYNCED_AT, lastSyncMessage: null, lastSyncResult: "succeeded" };
const failed: TSyncState = {
  lastSyncedAt: LAST_SYNCED_AT,
  lastSyncMessage: "Railway disabled updates",
  lastSyncResult: "failed"
};
const neverSucceeded: TSyncState = { lastSyncedAt: null, lastSyncMessage: "Invalid token", lastSyncResult: "failed" };
const brandNew: TSyncState = { lastSyncedAt: null, lastSyncMessage: null, lastSyncResult: null };

describe("secret sync status change", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test("flips to failed when a previously healthy sync fails its final attempt", async () => {
    syncSecrets.mockRejectedValue(new Error("upstream 500"));
    const { runSync } = createHarness(healthy);

    await expect(runSync(ATTEMPTS)).rejects.toThrow("upstream 500");

    expect(statusChangeCalls()).toEqual([{ destination: SecretSync.Railway, newStatus: "failed" }]);
  });

  test("uses the result before the job, not the Running status, across retries", async () => {
    syncSecrets.mockRejectedValue(new Error("upstream 500"));
    const { runSync } = createHarness(healthy);

    for (let attempt = 1; attempt < ATTEMPTS; attempt += 1) {
      // eslint-disable-next-line no-await-in-loop
      await expect(runSync(attempt)).rejects.toThrow();
    }
    expect(statusChangeCalls()).toEqual([]);
    expect(vi.mocked(recordSecretSyncOutcomeMetric)).toHaveBeenCalledTimes(ATTEMPTS - 1);

    await expect(runSync(ATTEMPTS)).rejects.toThrow();
    expect(statusChangeCalls()).toEqual([{ destination: SecretSync.Railway, newStatus: "failed" }]);
  });

  test("flips to failed when a non-retryable error ends a healthy sync early", async () => {
    syncSecrets.mockRejectedValue(new SecretSyncError({ message: "Forbidden", shouldRetry: false }));
    const { runSync } = createHarness(healthy);

    await runSync(1);

    expect(statusChangeCalls()).toEqual([{ destination: SecretSync.Railway, newStatus: "failed" }]);
  });

  test("does not count a sync that has never succeeded", async () => {
    syncSecrets.mockRejectedValue(new Error("invalid token"));

    await expect(createHarness(neverSucceeded).runSync(ATTEMPTS)).rejects.toThrow();
    await expect(createHarness(brandNew).runSync(ATTEMPTS)).rejects.toThrow();

    expect(statusChangeCalls()).toEqual([]);
  });

  test("does not flip again when an already failing sync fails", async () => {
    syncSecrets.mockRejectedValue(new Error("upstream 500"));
    const { runSync } = createHarness(failed);

    await expect(runSync(ATTEMPTS)).rejects.toThrow();

    expect(statusChangeCalls()).toEqual([]);
  });

  test("flips to healthy when a failing sync succeeds, and only once", async () => {
    syncSecrets.mockResolvedValue({} as never);
    const { runSync } = createHarness(failed);

    await runSync(1);
    await runSync(1);

    expect(statusChangeCalls()).toEqual([{ destination: SecretSync.Railway, newStatus: "healthy" }]);
  });

  test("does not flip to healthy when a healthy sync succeeds", async () => {
    syncSecrets.mockResolvedValue({} as never);

    await createHarness(healthy).runSync(1);
    await createHarness(brandNew).runSync(1);

    expect(statusChangeCalls()).toEqual([]);
  });

  test("records no status change on lock contention, and does not let it mask a later breakage", async () => {
    const contended = createHarness(healthy, { lockFails: true });

    await contended.runSync(1, { failedToAcquireLockCount: REQUEUE_LIMIT });

    expect(vi.mocked(recordSecretSyncOutcomeMetric)).toHaveBeenCalledWith({
      destination: SecretSync.Railway,
      operation: "sync",
      outcome: "failure",
      attemptsExhausted: true
    });
    expect(statusChangeCalls()).toEqual([]);

    syncSecrets.mockRejectedValue(new Error("upstream 500"));
    const afterContention = createHarness({
      lastSyncedAt: contended.state.lastSyncedAt,
      lastSyncMessage: contended.state.lastSyncMessage,
      lastSyncResult: contended.state.lastSyncResult
    });
    await expect(afterContention.runSync(ATTEMPTS)).rejects.toThrow();

    expect(statusChangeCalls()).toEqual([{ destination: SecretSync.Railway, newStatus: "failed" }]);
  });

  test("keeps a provider failure through later lock contention, so its recovery is still counted", async () => {
    syncSecrets.mockRejectedValue(new Error("upstream 500"));
    const broken = createHarness(healthy);
    await expect(broken.runSync(ATTEMPTS)).rejects.toThrow();

    const contended = createHarness(
      { lastSyncedAt: broken.state.lastSyncedAt, lastSyncMessage: null, lastSyncResult: broken.state.lastSyncResult },
      { lockFails: true }
    );
    await contended.runSync(1, { failedToAcquireLockCount: REQUEUE_LIMIT });
    expect(contended.state.lastSyncResult).toBe("failed");

    syncSecrets.mockResolvedValue({} as never);
    const recovered = createHarness({
      lastSyncedAt: contended.state.lastSyncedAt,
      lastSyncMessage: contended.state.lastSyncMessage,
      lastSyncResult: contended.state.lastSyncResult
    });
    await recovered.runSync(1);

    expect(statusChangeCalls()).toEqual([
      { destination: SecretSync.Railway, newStatus: "failed" },
      { destination: SecretSync.Railway, newStatus: "healthy" }
    ]);
  });

  test("counts the change once the result commits, even if the rest of the finished-run write fails", async () => {
    syncSecrets.mockRejectedValue(new Error("upstream 500"));
    const { runSync, state, secretSyncDAL } = createHarness(healthy);
    const writeRun = secretSyncDAL.updateById.getMockImplementation()!;
    secretSyncDAL.updateById.mockImplementation(async (id, data) => {
      if (data.lastSyncResult !== undefined) throw new Error("connection reset");
      return writeRun(id, data);
    });

    await expect(runSync(ATTEMPTS)).rejects.toThrow();
    expect(state.lastSyncResult).toBe("failed");
    expect(statusChangeCalls()).toEqual([{ destination: SecretSync.Railway, newStatus: "failed" }]);

    secretSyncDAL.updateById.mockImplementation(writeRun);
    await expect(runSync(ATTEMPTS)).rejects.toThrow();
    expect(statusChangeCalls()).toHaveLength(1);
  });

  test("reports a breakage once when two jobs loaded the same healthy sync", async () => {
    syncSecrets.mockRejectedValue(new Error("upstream 500"));
    const { runSync, state } = createHarness(healthy, { staleLoad: true });

    await expect(runSync(ATTEMPTS)).rejects.toThrow();
    await expect(runSync(ATTEMPTS)).rejects.toThrow();

    expect(state.lastSyncResult).toBe("failed");
    expect(statusChangeCalls()).toEqual([{ destination: SecretSync.Railway, newStatus: "failed" }]);
  });
});

describe("secret sync lock extension", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test("extends the lock by the wait plus a full lock duration, and releases the extended lock", async () => {
    const extendedLock = { release: vi.fn(async () => undefined) };
    const lock = { release: vi.fn(async () => undefined), extend: vi.fn(async () => extendedLock) };
    syncSecrets.mockImplementation(async (_sync, _payload, { extendLockForWait }) => {
      await extendLockForWait?.(30_000.4);
      return {} as never;
    });

    await createHarness(healthy, { lock }).runSync(1);

    // A jittered wait has fractional milliseconds, and redlock refuses a duration that isn't a whole number of them
    expect(lock.extend).toHaveBeenCalledWith(30_001 + 5 * 60 * 1000);
    expect(extendedLock.release).toHaveBeenCalledTimes(1);
    expect(lock.release).not.toHaveBeenCalled();
  });

  test("passes a failed extension to the destination, which decides to stop", async () => {
    const lock = {
      release: vi.fn(async () => undefined),
      extend: vi.fn(async () => {
        throw new Error("lock expired");
      })
    };
    syncSecrets.mockImplementation(async (_sync, _payload, { extendLockForWait }) => {
      await extendLockForWait?.(30_000);
      return {} as never;
    });

    await expect(createHarness(healthy, { lock }).runSync(ATTEMPTS)).rejects.toThrow("lock expired");
  });
});

describe("failure alert event", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test("is emitted in the transaction that marks a sync failed on its final attempt", async () => {
    syncSecrets.mockRejectedValue(new Error("upstream 500"));
    const { runSync, eventEmitter, secretSyncDAL, state } = createHarness(healthy);

    await expect(runSync(ATTEMPTS)).rejects.toThrow();

    expect(secretSyncDAL.updateById).toHaveBeenCalledWith(
      "sync-1",
      expect.objectContaining({ syncStatus: "failed" }),
      expect.objectContaining({ tx: TX })
    );
    expect(eventEmitter.emit).toHaveBeenCalledTimes(1);
    const [[events, tx]] = eventEmitter.emit.mock.calls;
    expect(tx).toBe(TX);
    expect(events.map((event) => event.type)).toEqual(["secret.sync.failed"]);
    expect(events[0].data).toMatchObject({
      orgId: "org-1",
      projectId: "project-1",
      resourceType: "secret.sync",
      resourceId: "sync-1",
      targetIds: ["sync-1"],
      action: "sync-secrets",
      failureMessage: state.lastSyncMessage
    });
  });

  test("is emitted in the transaction that marks a sync failed on lock contention", async () => {
    const { runSync, eventEmitter } = createHarness(healthy, { lockFails: true });

    await runSync(1, { failedToAcquireLockCount: REQUEUE_LIMIT });

    const [[events, tx]] = eventEmitter.emit.mock.calls;
    expect(tx).toBe(TX);
    expect(events[0].data).toMatchObject({ action: "sync-secrets" });
  });

  test("is not emitted for an attempt that will be retried", async () => {
    syncSecrets.mockRejectedValue(new Error("upstream 500"));
    const { runSync, eventEmitter } = createHarness(healthy);

    await expect(runSync(1)).rejects.toThrow();

    expect(eventEmitter.emit).not.toHaveBeenCalled();
  });

  test("is not emitted when a sync succeeds", async () => {
    syncSecrets.mockResolvedValue({} as never);
    const { runSync, eventEmitter } = createHarness(failed);

    await runSync(1);

    expect(eventEmitter.emit).not.toHaveBeenCalled();
  });
});

describe("sync alert cleanup", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test("the daily job pages through the alerts' sync ids and reaps each page's missing syncs", async () => {
    const { runJob, alertLifecycleService } = createHarness(healthy);
    const deletedIds = Array.from({ length: 501 }, (_, index) => `deleted-${String(index).padStart(3, "0")}`);
    alertLifecycleService.seedResourceIds("secret.sync", deletedIds);

    await runJob(QueueJobs.DailySecretSyncRetry);

    expect(alertLifecycleService.resourceIdPages).toEqual([
      { resourceType: "secret.sync", afterResourceId: undefined, limit: 500 },
      { resourceType: "secret.sync", afterResourceId: deletedIds[499], limit: 500 }
    ]);
    expect(alertLifecycleService.deletedForDeletedResources).toMatchObject([
      { resourceType: "secret.sync", resourceIds: deletedIds.slice(0, 500) },
      { resourceType: "secret.sync", resourceIds: [deletedIds[500]] }
    ]);
  });

  test("the daily job keeps the alerts of syncs that still exist", async () => {
    const { runJob, alertLifecycleService, existingSyncIds } = createHarness(healthy);
    const liveId = "3b6f8f0e-5c0a-4f43-8a3e-9a2b6d1c7e55";
    existingSyncIds.add(liveId);
    alertLifecycleService.seedResourceIds("secret.sync", [liveId, "deleted-1"]);

    await runJob(QueueJobs.DailySecretSyncRetry);

    expect(alertLifecycleService.deletedForDeletedResources).toMatchObject([
      { resourceType: "secret.sync", resourceIds: ["deleted-1"] }
    ]);
  });

  test("the daily job deletes nothing when no sync alert is orphaned", async () => {
    const { runJob, alertLifecycleService } = createHarness(healthy);

    await runJob(QueueJobs.DailySecretSyncRetry);

    expect(alertLifecycleService.deletedForDeletedResources).toHaveLength(0);
  });
});

describe("secret sync job deduplication", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test("queues sync jobs under one deduplication id per sync instead of a random job id", async () => {
    const { queue, queueService } = createHarness(healthy);

    await queue.queueSecretSyncSyncSecretsById({ syncId: "sync-1" });
    await queue.queueSecretSyncSyncSecretsById({ syncId: "sync-1" });
    await queue.queueSecretSyncSyncSecretsById({ syncId: "sync-2" });

    const queued = queueService.queue.mock.calls.map(([name, job, , opts]) => ({ name, job, opts }));
    expect(queued.map(({ opts }) => opts.deduplication)).toEqual([
      { id: "secret-sync-sync-secrets-sync-1", keepLastIfActive: true },
      { id: "secret-sync-sync-secrets-sync-1", keepLastIfActive: true },
      { id: "secret-sync-sync-secrets-sync-2", keepLastIfActive: true }
    ]);
    queued.forEach(({ name, job, opts }) => {
      expect(name).toBe(QueueName.AppConnectionSecretSync);
      expect(job).toBe(QueueJobs.SecretSyncSyncSecrets);
      expect(opts).not.toHaveProperty("jobId");
    });
  });

  test("requeues a lock failure under the same deduplication id, keeping its count and delay", async () => {
    const { runSync, queueService } = createHarness(healthy, { lockFails: true });

    await runSync(1, { failedToAcquireLockCount: 3 });

    expect(queueService.queue).toHaveBeenCalledTimes(1);
    const [, , data, opts] = queueService.queue.mock.calls[0];
    expect(data).toEqual({ syncId: "sync-1", failedToAcquireLockCount: 4 });
    expect(opts.deduplication).toEqual({ id: "secret-sync-sync-secrets-sync-1", keepLastIfActive: true });
    expect(opts.delay).toBeGreaterThan(0);
  });
});

describe("secret sync failed notifications", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test("skips without throwing when the project is not found, such as one pending deletion", async () => {
    const { runJob, state, projectDAL, inAppNotificationService } = createHarness(failed);

    await expect(
      runJob(QueueJobs.SecretSyncSendActionFailedNotifications, {
        secretSync: state,
        action: SecretSyncAction.SyncSecrets
      })
    ).resolves.toBeUndefined();

    expect(projectDAL.findById).toHaveBeenCalledWith("project-1");
    expect(inAppNotificationService.createUserNotifications).not.toHaveBeenCalled();
  });
});

describe("secret sync whose first run imports", () => {
  const getSecrets = vi.mocked(SecretSyncFns.getSecrets);
  const sizeLimitError = () =>
    new BadRequestError({
      name: "ResourceLimitExceeded",
      message: "This change would bring folder '/' of environment 'dev' over the 1 MB limit for one folder."
    });
  const importingSync = (initialSyncBehavior: SecretSyncInitialSyncBehavior) =>
    ({ ...brandNew, syncOptions: { initialSyncBehavior } }) as TSyncState;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(buildSyncPayload).mockResolvedValue({
      secrets: [{ key: "EXISTING", value: "old", id: "secret-1", comment: "", secretMetadata: [] }]
    } as never);
    getSecrets.mockResolvedValue({ NEW: { value: "new" }, EXISTING: { value: "changed" } } as never);
    rawWrites.createMany.mockResolvedValue([]);
    rawWrites.updateMany.mockResolvedValue([]);
  });

  test("fails a size limit refusal on the first attempt instead of retrying it", async () => {
    const { state, runSync } = createHarness(importingSync(SecretSyncInitialSyncBehavior.ImportPrioritizeSource));
    rawWrites.createMany.mockRejectedValue(sizeLimitError());

    await expect(runSync(1)).resolves.toBeUndefined();

    expect(state).toMatchObject({ syncStatus: "failed", lastSyncResult: "failed" });
    expect(state.lastSyncMessage).toContain("Nothing was imported: This change would bring folder '/'");
    expect(syncSecrets).not.toHaveBeenCalled();
  });

  test("says the new secrets went in when only the overwrite is refused, and drops the cache for them", async () => {
    const { state, runSync, secretV2BridgeDAL } = createHarness(
      importingSync(SecretSyncInitialSyncBehavior.ImportPrioritizeDestination)
    );
    rawWrites.updateMany.mockRejectedValue(sizeLimitError());

    await expect(runSync(1)).resolves.toBeUndefined();

    expect(state).toMatchObject({ syncStatus: "failed" });
    expect(state.lastSyncMessage).toContain("New secrets were imported, but existing ones were not overwritten: ");
    expect(secretV2BridgeDAL.invalidateSecretCacheByProjectId).toHaveBeenCalledWith("project-1");
  });

  test("still retries an import error that might not happen again", async () => {
    const { state, runSync } = createHarness(importingSync(SecretSyncInitialSyncBehavior.ImportPrioritizeSource));
    rawWrites.createMany.mockRejectedValue(new Error("connection reset"));

    await expect(runSync(1)).rejects.toThrow("connection reset");

    expect(state).not.toHaveProperty("syncStatus", "failed");
  });
});
