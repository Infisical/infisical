import { beforeEach, describe, expect, test, vi } from "vitest";

import { QueueName } from "@app/queue";
import { CertificateApplicationAlertEvent } from "@app/services/certificate/certificate-alert-events";

import { PkiSync, PkiSyncAction, PkiSyncFailureKind, PkiSyncStatus } from "./pki-sync-enums";
import { PkiSyncFns } from "./pki-sync-fns";
import {
  getHealthCheckSkipMessage,
  HealthCheckSkipReason,
  pkiSyncHealthCheckQueueFactory
} from "./pki-sync-health-check-queue";
import { HostCommandFailure } from "./pki-sync-host-command-fns";

vi.mock("@app/lib/config/env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/config/env")>()),
  getConfig: () => ({ OTEL_TELEMETRY_COLLECTION_ENABLED: false, isSecondaryInstance: false })
}));

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

vi.mock("./pki-sync-credentials-fns", () => ({
  hydratePkiSyncCredentials: vi.fn(async ({ pkiSync }: { pkiSync: unknown }) => pkiSync)
}));

vi.mock("./pki-sync-fns", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./pki-sync-fns")>();
  return {
    ...actual,
    PkiSyncFns: { ...actual.PkiSyncFns, runHealthCheck: vi.fn() }
  };
});

const TX = { isTransaction: true, executionPromise: Promise.resolve() };

const createHealthCheckHarness = (opts?: {
  updatedCount?: number;
  tryClaimJobSlot?: boolean;
  syncLockError?: Error;
  hostLockError?: Error;
}) => {
  const workers = new Map<string, (job: unknown) => Promise<void>>();
  const pkiSync = {
    id: "sync-1",
    name: "linux-sync",
    destination: PkiSync.LinuxServer,
    projectId: "proj-1",
    applicationId: "app-1",
    connectionId: "conn-1",
    syncStatus: PkiSyncStatus.Succeeded,
    destinationConfig: { host: "10.0.0.1" },
    syncOptions: { healthCheckCommand: "nginx -t" }
  };
  const recordHealthCheckOutcome = vi.fn(async () => opts?.updatedCount ?? 1);
  const createUserNotifications = vi.fn(async () => undefined);
  const pkiSyncDAL = {
    findById: vi.fn(async () => pkiSync),
    findPkiSyncsWithHealthCheckCommand: vi.fn(async () => []),
    findFailureNotificationRecipients: vi.fn(async () => ["user-admin"]),
    recordHealthCheckOutcome,
    transaction: vi.fn(async <T>(cb: (tx: unknown) => Promise<T>) => cb(TX))
  };
  const eventEmitter = { emit: vi.fn(async () => undefined) };
  const projectDAL = { findById: vi.fn(async () => ({ id: "proj-1", orgId: "org-1" })) };
  const queue = pkiSyncHealthCheckQueueFactory({
    cronJob: { register: vi.fn() } as never,
    queueService: {
      queue: vi.fn(async () => undefined),
      start: vi.fn((name: string, fn: (job: unknown) => Promise<void>) => {
        workers.set(name, fn);
      })
    } as never,
    pkiSyncDAL: pkiSyncDAL as never,
    keyStore: {
      acquireLock: vi.fn(async (resources: string[]) => {
        if (opts?.hostLockError && resources[0]?.includes("conn-1")) throw opts.hostLockError;
        if (opts?.syncLockError && resources[0]?.includes("sync-1")) throw opts.syncLockError;
        return { release: vi.fn(async () => undefined) };
      }),
      getItem: vi.fn(),
      setItemWithExpiry: vi.fn()
    } as never,
    connectionAccessService: {
      findById: vi.fn(),
      reveal: vi.fn(),
      saveRefreshedCredentials: vi.fn(),
      tryClaimJobSlot: vi.fn(async () => opts?.tryClaimJobSlot ?? true),
      releaseJobSlot: vi.fn(async () => undefined)
    },
    projectDAL: projectDAL as never,
    kmsDataKeyService: {} as never,
    kmsKeyService: {} as never,
    certificateDAL: {} as never,
    certificateBodyDAL: {} as never,
    certificateSecretDAL: {} as never,
    certificateAuthorityDAL: {} as never,
    certificateAuthorityCertDAL: {} as never,
    certificateSyncDAL: {} as never,
    auditLogService: { createAuditLog: vi.fn(async () => undefined) },
    inAppNotificationService: { createUserNotifications },
    eventEmitter: eventEmitter as never,
    pkiApplicationDAL: { findById: vi.fn(async () => ({ id: "app-1", name: "payments" })) } as never
  });
  queue.init();
  return {
    queue,
    worker: workers.get(QueueName.PkiSyncHealthCheck)!,
    pkiSyncDAL,
    recordHealthCheckOutcome,
    eventEmitter,
    projectDAL,
    createUserNotifications
  };
};

describe("getHealthCheckSkipMessage", () => {
  test("suggests {{certificateDirectory}} when a sync with no certificates can use it", () => {
    expect(getHealthCheckSkipMessage(HealthCheckSkipReason.NoCertificateData, PkiSync.LinuxServer)).toBe(
      "The health check did not run because it uses a variable that names a certificate and this sync has no active certificate linked. Link an active certificate, or use {{certificateDirectory}}."
    );
  });

  test("does not suggest {{certificateDirectory}} to a destination that rejects it", () => {
    expect(getHealthCheckSkipMessage(HealthCheckSkipReason.NoCertificateData, PkiSync.WindowsCertificateStore)).toBe(
      "The health check did not run because it uses a variable that names a certificate and this sync has no active certificate linked. Link an active certificate."
    );
  });
});

describe("pkiSyncHealthCheckQueueFactory failure alerts", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test("emits failure event inside the outcome transaction for scheduled failures, and skips emit when updatedCount is 0", async () => {
    vi.mocked(PkiSyncFns.runHealthCheck).mockResolvedValue({
      status: PkiSyncStatus.Failed,
      exitCode: 1,
      error: "config invalid"
    } as never);

    const h1 = createHealthCheckHarness({ updatedCount: 1 });
    await h1.worker({
      id: "pki-sync-health-check-sync-1",
      timestamp: 1700000000000,
      attemptsStarted: 1,
      attemptsMade: 0,
      opts: { attempts: 3 },
      data: { syncId: "sync-1" }
    });

    expect(h1.recordHealthCheckOutcome).toHaveBeenCalledWith(
      "sync-1",
      expect.objectContaining({ status: PkiSyncStatus.Failed }),
      TX,
      { connectionId: "conn-1", command: "nginx -t", destinationConfig: { host: "10.0.0.1" } }
    );
    expect(h1.eventEmitter.emit).toHaveBeenCalledTimes(1);
    const [events, txArg] = h1.eventEmitter.emit.mock.calls[0] as unknown as [
      Array<{ type: string; data: Record<string, unknown> }>,
      unknown
    ];
    expect(txArg).toBe(TX);
    expect(events[0].type).toBe(CertificateApplicationAlertEvent.SyncFailed);
    expect(events[0].data).toMatchObject({
      targetIds: ["sync-1"],
      action: PkiSyncAction.HealthCheck,
      failureKind: PkiSyncFailureKind.HealthCheck
    });

    const h0 = createHealthCheckHarness({ updatedCount: 0 });
    await h0.worker({
      id: "pki-sync-health-check-sync-1",
      timestamp: 1700000000000,
      attemptsStarted: 1,
      attemptsMade: 0,
      opts: { attempts: 3 },
      data: { syncId: "sync-1" }
    });
    expect(h0.eventEmitter.emit).not.toHaveBeenCalled();
    expect(h0.createUserNotifications).not.toHaveBeenCalled();
  });

  test("uses attemptsMade so a stalled unreachable check retries before emitting, and manual checks never emit", async () => {
    vi.mocked(PkiSyncFns.runHealthCheck).mockResolvedValue({
      status: PkiSyncStatus.Failed,
      failure: HostCommandFailure.Unreachable,
      error: "connection refused"
    } as never);

    const h = createHealthCheckHarness();
    await expect(
      h.worker({
        id: "pki-sync-health-check-sync-1",
        timestamp: 1700000000000,
        attemptsStarted: 3,
        attemptsMade: 1,
        opts: { attempts: 3 },
        data: { syncId: "sync-1" }
      })
    ).rejects.toThrow("could not reach the host");
    expect(h.eventEmitter.emit).not.toHaveBeenCalled();

    await h.worker({
      id: "pki-sync-health-check-sync-1",
      timestamp: 1700000000000,
      attemptsStarted: 4,
      attemptsMade: 2,
      opts: { attempts: 3 },
      data: { syncId: "sync-1" }
    });
    expect(h.eventEmitter.emit).toHaveBeenCalledTimes(1);

    const manual = createHealthCheckHarness();
    await manual.queue.runHealthCheckNow("sync-1");
    expect(manual.recordHealthCheckOutcome).toHaveBeenCalledTimes(1);
    expect(manual.eventEmitter.emit).not.toHaveBeenCalled();
  });

  test("records failure and emits alert when scheduled check exhausts retries due to host contention", async () => {
    const h = createHealthCheckHarness({ tryClaimJobSlot: false });

    await expect(
      h.worker({
        id: "pki-sync-health-check-sync-1",
        timestamp: 1700000000000,
        attemptsStarted: 1,
        attemptsMade: 0,
        opts: { attempts: 3 },
        data: { syncId: "sync-1" }
      })
    ).rejects.toThrow("concurrency limit");
    expect(h.eventEmitter.emit).not.toHaveBeenCalled();

    await expect(
      h.worker({
        id: "pki-sync-health-check-sync-1",
        timestamp: 1700000000000,
        attemptsStarted: 3,
        attemptsMade: 2,
        opts: { attempts: 3 },
        data: { syncId: "sync-1" }
      })
    ).rejects.toThrow("concurrency limit");
    expect(h.recordHealthCheckOutcome).toHaveBeenCalledWith(
      "sync-1",
      expect.objectContaining({ status: PkiSyncStatus.Failed }),
      TX,
      { connectionId: "conn-1", command: "nginx -t", destinationConfig: { host: "10.0.0.1" } }
    );
    expect(h.eventEmitter.emit).toHaveBeenCalledTimes(1);
    expect(h.createUserNotifications).not.toHaveBeenCalled();
  });

  test("truncates >255-char execution errors safely and propagates Redis lock errors on both lock levels", async () => {
    const hHost = createHealthCheckHarness({ hostLockError: new Error(`redis down ${"😀".repeat(300)}`) });

    await expect(
      hHost.worker({
        id: "pki-sync-health-check-sync-1",
        timestamp: 1700000000000,
        attemptsStarted: 3,
        attemptsMade: 2,
        opts: { attempts: 3 },
        data: { syncId: "sync-1" }
      })
    ).rejects.toThrow("redis down");
    const [, outcome] = hHost.recordHealthCheckOutcome.mock.calls[0] as unknown as [string, { message: string }];
    expect(Array.from(outcome.message).length).toBe(255);
    expect(outcome.message.endsWith("...")).toBe(true);
    expect(outcome.message).not.toContain("busy running another command");
    expect(outcome.message.isWellFormed()).toBe(true);
    expect(hHost.eventEmitter.emit).toHaveBeenCalledTimes(1);
    expect(hHost.createUserNotifications).not.toHaveBeenCalled();

    const hSync = createHealthCheckHarness({ syncLockError: new Error("sync lock redis down") });
    await expect(
      hSync.worker({
        id: "pki-sync-health-check-sync-1",
        timestamp: 1700000000000,
        attemptsStarted: 3,
        attemptsMade: 2,
        opts: { attempts: 3 },
        data: { syncId: "sync-1" }
      })
    ).rejects.toThrow("sync lock redis down");
    expect(hSync.eventEmitter.emit).toHaveBeenCalledTimes(1);
  });
});
