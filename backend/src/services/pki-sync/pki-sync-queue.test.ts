import { beforeEach, describe, expect, test, vi } from "vitest";

import { QueueJobs, QueueName } from "@app/queue";
import { CertificateApplicationAlertEvent } from "@app/services/certificate/certificate-alert-events";

import { PkiSync, PkiSyncAction, PkiSyncFailureKind, PkiSyncStatus } from "./pki-sync-enums";
import { PkiSyncError } from "./pki-sync-errors";
import { PkiSyncFns } from "./pki-sync-fns";
import { pkiSyncQueueFactory } from "./pki-sync-queue";

vi.mock("@app/lib/config/env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/config/env")>()),
  getConfig: () => ({ OTEL_TELEMETRY_COLLECTION_ENABLED: false })
}));

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

vi.mock("./pki-sync-credentials-fns", () => ({
  hydratePkiSyncCredentials: vi.fn(async ({ pkiSync }: { pkiSync: unknown }) => pkiSync)
}));

vi.mock("./pki-sync-certificate-map-fns", () => ({
  buildCertificateMap: vi.fn(async () => ({ certificateMap: {}, certificateMetadata: new Map() }))
}));

vi.mock("./pki-sync-fns", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./pki-sync-fns")>();
  return {
    ...actual,
    PkiSyncFns: { ...actual.PkiSyncFns, syncCertificates: vi.fn(), removeCertificates: vi.fn() }
  };
});

const TX = { isTransaction: true, executionPromise: Promise.resolve() };

const createHarness = (opts?: { lockFails?: boolean; updateReturnsRow?: boolean; telemetryThrows?: boolean }) => {
  const workers = new Map<string, (job: unknown) => Promise<void>>();
  const syncRow = {
    id: "sync-1",
    name: "prod-acm-sync",
    destination: PkiSync.AwsCertificateManager,
    projectId: "proj-1",
    applicationId: "app-1",
    subscriberId: null,
    connectionId: "conn-1",
    connection: { orgId: "org-1" },
    destinationConfig: {},
    syncOptions: {}
  };
  const update = vi.fn(async () =>
    opts?.updateReturnsRow === false
      ? []
      : [{ id: syncRow.id, projectId: syncRow.projectId, applicationId: syncRow.applicationId }]
  );
  const pkiSyncDAL = {
    findById: vi.fn(async () => syncRow),
    find: vi.fn(async () => []),
    findByScope: vi.fn(async () => []),
    findByDestinationAndOrgId: vi.fn(async () => []),
    findWindowsCertificateStoreSyncsHoldingCertificates: vi.fn(async () => []),
    updateDestinationState: vi.fn(),
    updateById: vi.fn(async () => syncRow),
    deleteById: vi.fn(async () => syncRow),
    update,
    findFailureNotificationRecipients: vi.fn(async () => []),
    primaryNode: vi.fn(),
    transaction: vi.fn(async <T>(cb: (tx: unknown) => Promise<T>) => cb(TX))
  };
  const eventEmitter = { emit: vi.fn(async () => undefined) };
  const projectDAL = { findById: vi.fn(async () => ({ id: "proj-1", orgId: "org-1" })) };
  const telemetryService = {
    sendPostHogEvents: vi.fn(async () => {
      if (opts?.telemetryThrows) throw new Error("redis stream unavailable");
    })
  };

  pkiSyncQueueFactory({
    queueService: {
      queue: vi.fn(async () => undefined),
      start: vi.fn((name: string, fn: (job: unknown) => Promise<void>) => {
        workers.set(name, fn);
      })
    } as never,
    kmsDataKeyService: {} as never,
    kmsKeyService: {} as never,
    connectionAccessService: {
      findById: vi.fn(),
      reveal: vi.fn(),
      saveRefreshedCredentials: vi.fn(),
      revealStored: vi.fn(),
      tryClaimJobSlot: vi.fn(async () => true),
      releaseJobSlot: vi.fn(async () => undefined)
    },
    keyStore: {
      acquireLock: vi.fn(async () => {
        if (opts?.lockFails) throw new Error("locked");
        return { release: vi.fn(async () => undefined) };
      }),
      getItem: vi.fn(),
      setItemWithExpiry: vi.fn()
    } as never,
    pkiSyncDAL: pkiSyncDAL as never,
    auditLogService: { createAuditLog: vi.fn(async () => undefined) },
    inAppNotificationService: { createUserNotifications: vi.fn(async () => undefined) },
    alertLifecycleService: { within: vi.fn() } as never,
    eventEmitter: eventEmitter as never,
    pkiApplicationDAL: { findById: vi.fn(async () => undefined) } as never,
    projectDAL: projectDAL as never,
    certificateDAL: { findActiveCertificatesByIds: vi.fn(async () => []) } as never,
    certificateBodyDAL: {} as never,
    certificateSecretDAL: {} as never,
    certificateAuthorityDAL: {} as never,
    certificateAuthorityCertDAL: {} as never,
    certificateSyncDAL: {
      bulkUpdateSyncStatus: vi.fn(async () => undefined),
      findByPkiSyncId: vi.fn(async () => [])
    } as never,
    telemetryService,
    oidcIssuerService: {} as never,
    instanceConfigService: {} as never
  });

  return {
    worker: workers.get(QueueName.PkiSync)!,
    pkiSyncDAL,
    update,
    eventEmitter,
    telemetryService
  };
};

describe("pkiSyncQueueFactory failure alerts", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test("waits until attemptsMade reaches attempts on stalled jobs before recording and emitting failure", async () => {
    vi.mocked(PkiSyncFns.syncCertificates).mockRejectedValue(new Error("transient timeout"));
    const h = createHarness();

    await expect(
      h.worker({
        id: "job-1",
        name: QueueJobs.PkiSyncSyncCertificates,
        attemptsStarted: 5,
        attemptsMade: 3,
        opts: { attempts: 5 },
        data: { syncId: "sync-1" }
      })
    ).rejects.toThrow("transient timeout");
    expect(h.update).not.toHaveBeenCalled();
    expect(h.eventEmitter.emit).not.toHaveBeenCalled();

    await expect(
      h.worker({
        id: "job-1",
        name: QueueJobs.PkiSyncSyncCertificates,
        attemptsStarted: 6,
        attemptsMade: 4,
        opts: { attempts: 5 },
        data: { syncId: "sync-1" }
      })
    ).rejects.toThrow("transient timeout");
    expect(h.update).toHaveBeenCalledWith(
      { id: "sync-1" },
      expect.objectContaining({ syncStatus: PkiSyncStatus.Failed }),
      TX
    );
    expect(h.eventEmitter.emit).toHaveBeenCalledTimes(1);
    const [events, txArg] = h.eventEmitter.emit.mock.calls[0] as unknown as [
      Array<{ type: string; data: Record<string, unknown> }>,
      unknown
    ];
    expect(txArg).toBe(TX);
    expect(events[0].type).toBe(CertificateApplicationAlertEvent.SyncFailed);
    expect(events[0].data).toMatchObject({
      targetIds: ["sync-1"],
      action: PkiSyncAction.SyncCertificates,
      failureKind: PkiSyncFailureKind.Sync
    });
  });

  test("emits immediately for non-retryable PkiSyncError and swallows post-commit telemetry failures", async () => {
    vi.mocked(PkiSyncFns.syncCertificates).mockRejectedValue(
      new PkiSyncError({ message: "bad credentials", shouldRetry: false })
    );
    const h = createHarness({ telemetryThrows: true });

    await expect(
      h.worker({
        id: "job-2",
        name: QueueJobs.PkiSyncSyncCertificates,
        attemptsStarted: 1,
        attemptsMade: 0,
        opts: { attempts: 5 },
        data: { syncId: "sync-1" }
      })
    ).resolves.toBeUndefined();

    expect(h.eventEmitter.emit).toHaveBeenCalledTimes(1);
    expect(h.telemetryService.sendPostHogEvents).toHaveBeenCalledTimes(1);
  });

  test.each([
    {
      name: QueueJobs.PkiSyncImportCertificates,
      action: PkiSyncAction.ImportCertificates,
      status: { importStatus: PkiSyncStatus.Failed, lastImportJobId: "job-final" }
    },
    {
      name: QueueJobs.PkiSyncRemoveCertificates,
      action: PkiSyncAction.RemoveCertificates,
      status: { removeStatus: PkiSyncStatus.Failed, lastRemoveJobId: "job-final" }
    }
  ])("$action records the failure and emits once on the final attempt only", async ({ name, action, status }) => {
    vi.mocked(PkiSyncFns.removeCertificates).mockRejectedValue(new Error("destination unreachable"));
    const h = createHarness();
    const job = (attemptsMade: number) => ({
      id: "job-final",
      name,
      attemptsStarted: attemptsMade + 1,
      attemptsMade,
      opts: { attempts: 3 },
      data: { syncId: "sync-1", certificateIds: ["cert-1"], deleteSyncOnComplete: true }
    });

    await expect(h.worker(job(1))).rejects.toThrow();
    expect(h.update).not.toHaveBeenCalled();
    expect(h.eventEmitter.emit).not.toHaveBeenCalled();

    await expect(h.worker(job(2))).rejects.toThrow();
    expect(h.update).toHaveBeenCalledWith({ id: "sync-1" }, expect.objectContaining(status), TX);
    expect(h.pkiSyncDAL.deleteById).not.toHaveBeenCalled();
    expect(h.eventEmitter.emit).toHaveBeenCalledTimes(1);
    const [events] = h.eventEmitter.emit.mock.calls[0] as unknown as [Array<{ data: Record<string, unknown> }>];
    expect(events[0].data).toMatchObject({ targetIds: ["sync-1"], action, failureKind: PkiSyncFailureKind.Sync });
  });

  test("emits on lock exhaustion only when the sync row still exists", async () => {
    const hExists = createHarness({ lockFails: true, updateReturnsRow: true });
    await hExists.worker({
      id: "job-3",
      name: QueueJobs.PkiSyncSyncCertificates,
      attemptsStarted: 1,
      attemptsMade: 0,
      opts: { attempts: 5 },
      data: { syncId: "sync-1", failedToAcquireLockCount: 30 }
    });
    expect(hExists.eventEmitter.emit).toHaveBeenCalledTimes(1);

    const hGone = createHarness({ lockFails: true, updateReturnsRow: false });
    await hGone.worker({
      id: "job-4",
      name: QueueJobs.PkiSyncSyncCertificates,
      attemptsStarted: 1,
      attemptsMade: 0,
      opts: { attempts: 5 },
      data: { syncId: "sync-1", failedToAcquireLockCount: 30 }
    });
    expect(hGone.eventEmitter.emit).not.toHaveBeenCalled();
  });
});
