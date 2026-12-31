import { randomUUID } from "node:crypto";

import type { TReadOptions } from "@app/domains/lib/data-access";
import { ReadFrom } from "@app/domains/lib/data-access";
import { EventType } from "@app/domains/platform/audit-log-core/ce/module";
import type { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { logger } from "@app/lib/logger";

import type { TDataSourceRecord } from "../../models/data-source";
import { Scan, type TScanRecord } from "../../models/scan";
import { ScanConfig } from "../../models/scan-config";
import type { TScanMatch } from "../../models/scan-match";
import { DUPLICATE_FULL_SCAN_STATUS_MESSAGE, RESOURCE_SKIPPED_STATUS_MESSAGE } from "../../models/scan-status-messages";
import { SecretScanningAlertEvent } from "../../models/secret-scanning-alert-defaults";
import {
  SecretScanningDataSource,
  SecretScanningFindingSeverity,
  SecretScanningFindingStatus,
  SecretScanningScanStatus,
  SecretScanningScanTrigger,
  SecretScanningScanType
} from "../../models/secret-scanning-enums";
import { buildSecretScanning } from "../../testing/build-secret-scanning";
import { FindingRowsBuilder } from "../helpers/finding-rows-builder";
import type { TNotificationJob, TRealtimeScanJob } from "../helpers/scan-queue-types";
import { ScanExecutionService } from "./service";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("@app/lib/config/env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/config/env")>()),
  getConfig: () => ({ SECRET_SCANNING_CLONE_TIMEOUT: 1000, SECRET_SCANNING_SCAN_TIMEOUT: 1000 })
}));

const LAST_ATTEMPT = { attemptsMade: 2, attemptLimit: 3 };

const COMMITS = ["a", "b", "c", "d", "e"].map((letter) => letter.repeat(40));

const matchOf = (secretValue: string, commit = COMMITS[0]): TScanMatch => ({
  fingerprint: `${commit}:config.yml:generic-api-key:1:${secretValue}`,
  rule: "generic-api-key",
  severity: SecretScanningFindingSeverity.High,
  details: { commit },
  secretValue
});

const pullRequestPayload = {
  installationId: "7",
  repository: { id: 42, full_name: "acme/api" },
  pullRequest: { number: 3, baseSha: "base", headSha: "head" },
  checkRunId: 9
};

const loggedLines = () =>
  [vi.mocked(logger.info), vi.mocked(logger.warn), vi.mocked(logger.error)]
    .flatMap((log) => log.mock.calls as unknown[][])
    .map((args) => String(args.at(-1)))
    .filter((line) => line.startsWith("secretScanningV2Queue"));

type TFindById = { findById(id: string, options?: TReadOptions): Promise<unknown> };

// The options of each findById, in the order the stores are given.
const recordReads = (...stores: TFindById[]) => {
  const reads = stores.map((store) => vi.spyOn(store, "findById"));
  return () => reads.map(({ mock }) => mock.calls.map(([, options]) => options));
};

const FROM_PRIMARY = { readFrom: ReadFrom.Primary };

const setup = async ({
  type = SecretScanningScanType.Historical,
  commitBatchSize = 2,
  scan: scanOverrides
}: { type?: SecretScanningScanType; commitBatchSize?: number; scan?: Partial<TScanRecord> } = {}) => {
  const built = buildSecretScanning();
  const { seed, state, project, scannerClient, fullScanLeaseCache } = built;
  const dataSource = await seed.dataSource({ project });
  const resource = await seed.resource({ dataSourceId: dataSource.id, externalId: "42", name: "acme/api" });
  const scan = await seed.scan({
    resourceId: resource.id,
    type,
    status: SecretScanningScanStatus.Queued,
    ...scanOverrides
  });
  const provider = built.providerClients[SecretScanningDataSource.GitHub];
  provider.resources = [{ externalId: resource.externalId, name: resource.name }];
  scannerClient.commits = COMMITS;

  let openTransactions = 0;
  const run = built.transactionRunner.run.bind(built.transactionRunner);
  vi.spyOn(built.transactionRunner, "run").mockImplementation(async (work) => {
    openTransactions += 1;
    try {
      return await run(work);
    } finally {
      openTransactions -= 1;
    }
  });

  // One entry per blind index computed: whether a transaction was open.
  const indexedInTransaction: boolean[] = [];
  const createCipherPair = built.kmsDataKeyService.createCipherPairWithDataKey.bind(built.kmsDataKeyService);
  const kmsDataKeyService: Pick<TKmsDataKeyService, "createCipherPairWithDataKey"> = {
    createCipherPairWithDataKey: async (...input) => {
      const cipherPair = await createCipherPair(...input);
      return {
        ...cipherPair,
        generateSecretBlindIndex: (value) => {
          indexedInTransaction.push(openTransactions > 0);
          return cipherPair.generateSecretBlindIndex(value);
        }
      };
    }
  };

  const service = new ScanExecutionService(
    built.transactionRunner,
    built.dataSourceStore,
    built.resourceStore,
    built.scanStore,
    built.scanConfigStore,
    fullScanLeaseCache,
    built.connectionAccessService,
    scannerClient,
    built.providerClients,
    new FindingRowsBuilder(built.projectsService, kmsDataKeyService),
    built.scanOutcome,
    built.scanAuditRecorder,
    built.legacyPorts,
    { commitBatchSize }
  );

  const ids = { scanId: scan.id, resourceId: resource.id, dataSourceId: dataSource.id };
  const runFullScan = (attempt = { attemptsMade: 0, attemptLimit: 3 }) =>
    service.runFullScan({ jobId: scan.id, data: ids, ...attempt });
  const runRealtimeScan = (attempt = { attemptsMade: 0, attemptLimit: 1 }) =>
    service.runRealtimeScan({
      jobId: scan.id,
      data: {
        ...ids,
        dataSourceType: SecretScanningDataSource.GitHub,
        payload: pullRequestPayload
      } as TRealtimeScanJob,
      ...attempt
    });

  const savedScan = () => state.scans.get(scan.id)!;
  const events = () => built.eventEmitterService.emitted;
  const auditedOf = (eventType: EventType) =>
    built.auditLogRecorderService.recorded
      .map(({ input }) => input.event)
      .filter((event) => event.type === eventType)
      .map(({ metadata }) => metadata);
  const auditedScans = () => auditedOf(EventType.SECRET_SCANNING_DATA_SOURCE_SCAN);
  const auditedFindings = () => auditedOf(EventType.SECRET_SCANNING_FINDING_UPDATE);
  const isLeaseFree = () => fullScanLeaseCache.acquire({ resourceId: resource.id, scanId: randomUUID() });
  const closeScanElsewhere = () =>
    state.scans.set(scan.id, { ...savedScan(), status: SecretScanningScanStatus.Failed });
  const seedResolvedFinding = async (match: TScanMatch) => {
    const toRows = await new FindingRowsBuilder(built.projectsService, built.kmsDataKeyService).forProject(
      project.projectId
    );
    const [{ secretFindingBlindIndex }] = await toRows([match]);
    const earlier = await seed.scan({ resourceId: resource.id });
    return seed.locatedFinding(earlier, { secretFindingBlindIndex, status: SecretScanningFindingStatus.Resolved });
  };
  const reportCalls = () =>
    provider.calls.filter(({ method }) => method.startsWith("report.")).map(({ method }) => method);

  return {
    ...built,
    dataSource,
    resource,
    scan,
    provider,
    service,
    runFullScan,
    runRealtimeScan,
    savedScan,
    events,
    auditedScans,
    auditedFindings,
    isLeaseFree,
    closeScanElsewhere,
    seedResolvedFinding,
    reportCalls,
    indexedInTransaction
  };
};

const setupRealtime = (scan?: Partial<TScanRecord>) =>
  setup({
    type: SecretScanningScanType.Realtime,
    scan: { trigger: SecretScanningScanTrigger.PullRequest, metadata: { created: true }, ...scan }
  });

beforeEach(() => {
  vi.clearAllMocks();
});

describe("ScanExecutionService.runFullScan", () => {
  test("should save what each batch finds and complete the scan", async () => {
    // Setup
    const { state, project, dataSource, resource, scan, ...given } = await setup();
    given.scannerClient.historyMatches = [
      [matchOf("one"), matchOf("two")],
      [matchOf("one", COMMITS[2])],
      [matchOf("three", COMMITS[4])]
    ];

    // Action
    await given.runFullScan();

    // Assert
    expect(state.locations.size).toBe(4);
    expect(state.findings.size).toBe(3);
    expect(given.savedScan()).toMatchObject({
      status: SecretScanningScanStatus.Completed,
      lastScannedCommit: COMMITS[4]
    });
    expect(given.events()).toEqual([
      expect.objectContaining({
        type: SecretScanningAlertEvent.SecretsDetected,
        data: expect.objectContaining({ unresolvedFindings: 3 }) as unknown
      })
    ]);
    expect(given.auditedScans()).toEqual([
      {
        dataSourceId: dataSource.id,
        dataSourceName: dataSource.name,
        dataSourceType: dataSource.type,
        resourceId: resource.id,
        resourceName: resource.name,
        scanId: scan.id,
        scanStatus: SecretScanningScanStatus.Completed,
        scanType: SecretScanningScanType.Historical,
        numberOfSecretsDetected: 3
      }
    ]);
    expect(given.completedScans).toEqual([
      {
        projectId: project.projectId,
        orgId: project.orgId,
        type: dataSource.type,
        scanType: SecretScanningScanType.Historical,
        findingCount: 4
      }
    ]);
    expect(given.scannerClient.deletedTempFolders).toEqual(given.scannerClient.tempFolders);
    expect(await given.isLeaseFree()).toBe(true);
  });

  test("should resume a retry after the last batch it saved and count that batch's findings too", async () => {
    // Setup
    const { state, scannerClient, savedScan, events, auditedScans, runFullScan } = await setup();
    const scanHistory = vi
      .spyOn(scannerClient, "scanHistory")
      .mockResolvedValueOnce([matchOf("one")])
      .mockRejectedValueOnce(new Error("killed"));
    await expect(runFullScan()).rejects.toThrow("killed");
    const interrupted = savedScan();
    scanHistory.mockResolvedValueOnce([matchOf("two", COMMITS[2])]).mockResolvedValueOnce([]);

    // Action
    await runFullScan({ attemptsMade: 1, attemptLimit: 3 });

    // Assert
    expect(interrupted).toMatchObject({
      status: SecretScanningScanStatus.Scanning,
      lastScannedCommit: COMMITS[1]
    });
    expect(scanHistory.mock.calls.slice(2).map(([{ batch }]) => batch?.lastCommit)).toEqual([COMMITS[3], COMMITS[4]]);
    expect(savedScan().status).toBe(SecretScanningScanStatus.Completed);
    expect(state.findings.size).toBe(2);
    expect(auditedScans()).toEqual([expect.objectContaining({ numberOfSecretsDetected: 2 })]);
    expect(events()).toEqual([
      expect.objectContaining({ data: expect.objectContaining({ unresolvedFindings: 2 }) as unknown })
    ]);
  });

  test("should not save a batch's findings when its commit can't be saved", async () => {
    // Setup
    const { state, scannerClient, savedScan, runFullScan } = await setup();
    scannerClient.historyMatches = [[matchOf("one")]];
    vi.spyOn(Scan, "recordProgress").mockImplementationOnce(() => {
      throw new Error("database is gone");
    });

    // Action
    const result = runFullScan();

    // Assert
    await expect(result).rejects.toThrow("database is gone");
    expect(state.findings.size).toBe(0);
    expect(savedScan().lastScannedCommit).toBeNull();
  });

  test("should scan the whole history at once, without planning, when the batch size is 0", async () => {
    // Setup
    const { state, scannerClient, savedScan, runFullScan } = await setup({ commitBatchSize: 0 });
    scannerClient.historyMatches = [[matchOf("one")]];

    // Action
    await runFullScan();

    // Assert
    expect(scannerClient.planRequests).toEqual([]);
    expect(scannerClient.historyScans.map(({ batch }) => batch)).toEqual([undefined]);
    expect(state.findings.size).toBe(1);
    expect(savedScan()).toMatchObject({ status: SecretScanningScanStatus.Completed, lastScannedCommit: null });
  });

  test("should complete a repository with no commits", async () => {
    // Setup
    const { scannerClient, savedScan, auditedScans, runFullScan } = await setup();
    scannerClient.commits = [];

    // Action
    await runFullScan();

    // Assert
    expect(savedScan().status).toBe(SecretScanningScanStatus.Completed);
    expect(auditedScans()).toEqual([expect.objectContaining({ numberOfSecretsDetected: 0 })]);
  });

  test("should clone a renamed resource under its current name and save the name", async () => {
    // Setup
    const { state, resource, provider, auditedScans, runFullScan } = await setup();
    provider.resources = [{ externalId: resource.externalId, name: "acme/renamed" }];
    provider.failures.set("cloneResource", new Error("clone failed"));

    // Action
    const result = runFullScan(LAST_ATTEMPT);

    // Assert
    await expect(result).rejects.toThrow("clone failed");
    expect(state.resources.get(resource.id)?.name).toBe("acme/renamed");
    expect(provider.callsTo("cloneResource")).toEqual([expect.objectContaining({ resourceName: "acme/renamed" })]);
    expect(auditedScans()).toEqual([expect.objectContaining({ resourceName: "acme/renamed" })]);
  });

  test.each([
    { trigger: SecretScanningScanTrigger.Manual, status: SecretScanningScanStatus.Failed },
    { trigger: SecretScanningScanTrigger.Push, status: SecretScanningScanStatus.Completed }
  ])("should end as $status for an unlisted resource scanned by $trigger", async ({ trigger, status }) => {
    // Setup
    const { resource, provider, savedScan, runFullScan } = await setup({ scan: { trigger } });
    provider.unlistedExternalIds.add(resource.externalId);

    // Action
    await runFullScan();

    // Assert
    expect(savedScan().status).toBe(status);
  });

  test("should skip a resource the provider no longer has, without a clone, a retry or an alert", async () => {
    // Setup
    const { provider, savedScan, events, auditedScans, isLeaseFree, runFullScan } = await setup();
    provider.resources = [];

    // Action
    await runFullScan();

    // Assert
    expect(provider.callsTo("cloneResource")).toEqual([]);
    expect(savedScan()).toMatchObject({
      status: SecretScanningScanStatus.Failed,
      statusMessage: RESOURCE_SKIPPED_STATUS_MESSAGE
    });
    expect(events()).toEqual([]);
    expect(auditedScans()).toEqual([]);
    expect(await isLeaseFree()).toBe(true);
  });

  test("should fail a scan of a resource another scan holds, without an alert, and leave that scan's lease", async () => {
    // Setup
    const { resource, provider, scannerClient, fullScanLeaseCache, ...given } = await setup();
    await fullScanLeaseCache.acquire({ resourceId: resource.id, scanId: randomUUID() });

    // Action
    await given.runFullScan();

    // Assert
    expect(given.savedScan()).toMatchObject({
      status: SecretScanningScanStatus.Failed,
      statusMessage: DUPLICATE_FULL_SCAN_STATUS_MESSAGE
    });
    expect(provider.callsTo("cloneResource")).toEqual([]);
    expect(given.events()).toEqual([]);
    expect(await given.isLeaseFree()).toBe(false);
    expect(scannerClient.deletedTempFolders).toEqual(scannerClient.tempFolders);
  });

  test("should stop without completing the scan once another scan takes its lease", async () => {
    // Setup
    const { resource, scannerClient, fullScanLeaseCache, savedScan, completedScans, ...given } = await setup();
    vi.spyOn(scannerClient, "scanHistory").mockImplementationOnce(async () => {
      await fullScanLeaseCache.release({ resourceId: resource.id, scanId: given.scan.id });
      await fullScanLeaseCache.acquire({ resourceId: resource.id, scanId: randomUUID() });
      return [matchOf("one")];
    });

    // Action
    await given.runFullScan();

    // Assert
    expect(scannerClient.historyScans).toEqual([]);
    expect(given.state.findings.size).toBe(1);
    expect(savedScan().status).toBe(SecretScanningScanStatus.Scanning);
    expect(completedScans).toEqual([]);
    expect(await given.isLeaseFree()).toBe(false);
  });

  test("should not start a scan that is already closed", async () => {
    // Setup
    const { scan, provider, savedScan, runFullScan } = await setup({
      scan: { status: SecretScanningScanStatus.Completed }
    });

    // Action
    await runFullScan();

    // Assert
    expect(savedScan()).toEqual(scan);
    expect(provider.calls).toEqual([]);
  });

  test("should keep the findings but not the outcome when the scan is closed while it runs", async () => {
    // Setup
    const { state, scannerClient, closeScanElsewhere, savedScan, ...given } = await setup();
    const reopened = await given.seedResolvedFinding(matchOf("one"));
    vi.spyOn(scannerClient, "scanHistory").mockImplementationOnce(async () => {
      closeScanElsewhere();
      return [matchOf("one")];
    });

    // Action
    await given.runFullScan();

    // Assert
    expect(state.findings.get(reopened.id)?.status).toBe(SecretScanningFindingStatus.Unresolved);
    expect(given.auditedFindings()).toEqual([expect.objectContaining({ findingId: reopened.id })]);
    expect(savedScan()).toMatchObject({ status: SecretScanningScanStatus.Failed, lastScannedCommit: null });
    expect(scannerClient.historyScans).toEqual([]);
    expect(given.auditedScans()).toEqual([]);
    expect(given.completedScans).toEqual([]);
    expect(given.events()).toEqual([]);
  });

  test("should leave the scan running for the next attempt when one fails", async () => {
    // Setup
    const { scannerClient, savedScan, events, auditedScans, isLeaseFree, runFullScan } = await setup();
    scannerClient.failures.scanHistory = new Error("scanner crashed");

    // Action
    const result = runFullScan({ attemptsMade: 1, attemptLimit: 3 });

    // Assert
    await expect(result).rejects.toThrow("scanner crashed");
    expect(savedScan()).toMatchObject({ status: SecretScanningScanStatus.Scanning, statusMessage: null });
    expect(events()).toEqual([]);
    expect(auditedScans()).toEqual([]);
    expect(scannerClient.deletedTempFolders).toEqual(scannerClient.tempFolders);
    expect(await isLeaseFree()).toBe(true);
  });

  test("should fail the scan, alert and still throw when the last attempt fails", async () => {
    // Setup
    const { scannerClient, savedScan, events, auditedScans, runFullScan } = await setup();
    scannerClient.failures.scanHistory = new Error("scanner crashed");

    // Action
    const result = runFullScan(LAST_ATTEMPT);

    // Assert
    await expect(result).rejects.toThrow("scanner crashed");
    expect(savedScan()).toMatchObject({
      status: SecretScanningScanStatus.Failed,
      statusMessage: "scanner crashed"
    });
    expect(events()).toEqual([expect.objectContaining({ type: SecretScanningAlertEvent.ScanFailed })]);
    expect(auditedScans()).toEqual([expect.objectContaining({ scanStatus: SecretScanningScanStatus.Failed })]);
  });

  test("should retry when the connection's credentials can't be read", async () => {
    // Setup
    const { connectionAccessService, savedScan, runFullScan } = await setup();
    connectionAccessService.revealFailure = new Error("KMS is unavailable");

    // Action
    const result = runFullScan();

    // Assert
    await expect(result).rejects.toThrow("KMS is unavailable");
    expect(savedScan().status).toBe(SecretScanningScanStatus.Scanning);
  });

  test.each(["dataSources", "resources", "scans"] as const)(
    "should finish without scanning when its row in %s is gone",
    async (table) => {
      // Setup
      const { state, dataSource, resource, scan, scannerClient, runFullScan } = await setup();
      state[table].delete({ dataSources: dataSource, resources: resource, scans: scan }[table].id);

      // Action
      await runFullScan();

      // Assert
      expect(scannerClient.tempFolders).toEqual([]);
      expect(loggedLines()).toEqual([
        `secretScanningV2Queue: Full Scan aborted, scan no longer exists [scanId=${scan.id}] [resourceId=${resource.id}] [dataSourceId=${dataSource.id}] [jobId=${scan.id}] retryCount=[1/3]`
      ]);
    }
  );

  test("should finish without a retry when the data source is deleted while it runs", async () => {
    // Setup
    const { state, dataSource, resource, scan, scannerClient, events, runFullScan } = await setup();
    vi.spyOn(scannerClient, "scanHistory").mockImplementationOnce(async () => {
      state.deleteDataSource(dataSource.id);
      throw new Error("insert violates a foreign key");
    });

    // Action
    await runFullScan(LAST_ATTEMPT);

    // Assert
    expect(loggedLines().at(-1)).toBe(
      `secretScanningV2Queue: Full Scan aborted, scan was deleted while running [scanId=${scan.id}] [resourceId=${resource.id}] [dataSourceId=${dataSource.id}] [jobId=${scan.id}] retryCount=[3/3]`
    );
    expect(events()).toEqual([]);
    expect(scannerClient.deletedTempFolders).toEqual(scannerClient.tempFolders);
  });

  test("should finish without a retry when the connection went with the data source", async () => {
    // Setup
    const { state, dataSource, connectionAccessService, runFullScan } = await setup();
    vi.spyOn(connectionAccessService, "reveal").mockImplementationOnce(async () => {
      state.deleteDataSource(dataSource.id);
      return null;
    });

    // Action
    const result = runFullScan();

    // Assert
    await expect(result).resolves.toBeUndefined();
    expect(loggedLines().at(-1)).toContain("Full Scan aborted, scan was deleted while running");
  });

  test("should throw when the temp folder can't be deleted", async () => {
    // Setup
    const { scannerClient, savedScan, runFullScan } = await setup();
    scannerClient.failures.deleteTempFolder = new Error("folder is busy");

    // Action
    const result = runFullScan();

    // Assert
    await expect(result).rejects.toThrow("folder is busy");
    expect(savedScan().status).toBe(SecretScanningScanStatus.Completed);
  });

  test("should delete the temp folder even when the lease can't be released", async () => {
    // Setup
    const { scannerClient, fullScanLeaseCache, runFullScan } = await setup();
    vi.spyOn(fullScanLeaseCache, "release").mockRejectedValueOnce(new Error("Redis is down"));

    // Action
    const result = runFullScan();

    // Assert
    await expect(result).rejects.toThrow("Redis is down");
    expect(scannerClient.deletedTempFolders).toEqual(scannerClient.tempFolders);
  });

  test.each([
    { content: "[allowlist]", expected: "/tmp/fake-infisical-scan-1/infisical-scan.toml" },
    { content: "", expected: undefined },
    { content: null, expected: undefined }
  ])(
    "should scan with the project's configuration only when it has content ($content)",
    async ({ content, expected }) => {
      // Setup
      const { project, scanConfigStore, scannerClient, runFullScan } = await setup();
      await scanConfigStore.save(ScanConfig.create({ projectId: project.projectId, content }));

      // Action
      await runFullScan();

      // Assert
      expect(new Set(scannerClient.historyScans.map(({ configPath }) => configPath))).toEqual(new Set([expected]));
      expect(scannerClient.writtenConfigs).toHaveLength(expected ? 1 : 0);
    }
  );

  test("should read the data source, resource, scan and connection from the primary", async () => {
    // Setup
    const { dataSourceStore, resourceStore, scanStore, connectionAccessService, runFullScan } = await setup();
    const reads = recordReads(dataSourceStore, resourceStore, scanStore);

    // Action
    await runFullScan();

    // Assert
    expect(reads()).toEqual([[FROM_PRIMARY], [FROM_PRIMARY], [FROM_PRIMARY]]);
    expect(connectionAccessService.calls.map(({ options }) => options)).toEqual([FROM_PRIMARY]);
  });

  test("should look for a deleted scan on the primary when a run fails", async () => {
    // Setup
    const { scanStore, scannerClient, runFullScan } = await setup();
    scannerClient.failures.scanHistory = new Error("scanner crashed");
    const reads = recordReads(scanStore);

    // Action
    const result = runFullScan();

    // Assert
    await expect(result).rejects.toThrow("scanner crashed");
    expect(reads()).toEqual([[FROM_PRIMARY, FROM_PRIMARY]]);
  });

  test("should record progress as it starts, so a slow clone isn't taken for a stuck scan", async () => {
    // Setup
    const lastProgress = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const { provider, savedScan, runFullScan } = await setup({
      scan: { status: SecretScanningScanStatus.Scanning, progressUpdatedAt: lastProgress }
    });
    provider.failures.set("cloneResource", new Error("clone failed"));

    // Action
    const result = runFullScan();

    // Assert
    await expect(result).rejects.toThrow("clone failed");
    expect(savedScan().progressUpdatedAt?.getTime()).toBeGreaterThan(lastProgress.getTime());
  });

  test("should fail a repository that is over the size limit once cloned, without scanning it", async () => {
    // Setup
    const { scannerClient, savedScan, runFullScan } = await setup();
    scannerClient.maxRepositorySizeMb = 1;
    scannerClient.clonedSizeMb = 2;
    const message = '"acme/api" is 2 MB, which exceeds the 1 MB scanning limit.';

    // Action
    const result = runFullScan(LAST_ATTEMPT);

    // Assert
    await expect(result).rejects.toThrow(message);
    expect(savedScan()).toMatchObject({ status: SecretScanningScanStatus.Failed, statusMessage: message });
    expect(scannerClient.planRequests).toEqual([]);
    expect(scannerClient.historyScans).toEqual([]);
  });

  test("should fail the scan and alert when its connection is gone on the last attempt", async () => {
    // Setup
    const { dataSource, connectionAccessService, provider, savedScan, events, runFullScan } = await setup();
    connectionAccessService.connections.delete(dataSource.connectionId!);
    const message = `The App Connection of Data Source "${dataSource.name}" was deleted.`;

    // Action
    const result = runFullScan(LAST_ATTEMPT);

    // Assert
    await expect(result).rejects.toThrow(message);
    expect(savedScan()).toMatchObject({ status: SecretScanningScanStatus.Failed, statusMessage: message });
    expect(provider.calls).toEqual([]);
    expect(events()).toEqual([
      expect.objectContaining({
        type: SecretScanningAlertEvent.ScanFailed,
        data: expect.objectContaining({ errorMessage: message }) as unknown
      })
    ]);
  });

  test("should compute a batch's blind indexes before its transaction opens", async () => {
    // Setup
    const { scannerClient, state, indexedInTransaction, runFullScan } = await setup();
    scannerClient.historyMatches = [[matchOf("one"), matchOf("two")]];

    // Action
    await runFullScan();

    // Assert
    expect(state.findings.size).toBe(2);
    expect(indexedInTransaction).toEqual([false, false]);
  });
});

describe("ScanExecutionService.runRealtimeScan", () => {
  test("should save the findings, complete the scan and then its report", async () => {
    // Setup
    const { state, provider, project, dataSource, savedScan, ...given } = await setupRealtime();
    const repeated = { ...matchOf("one"), fingerprint: matchOf("one", COMMITS[1]).fingerprint };
    provider.changeFindings = [matchOf("one"), repeated, repeated];
    provider.completedScanMetadata = { completed: true };

    // Action
    await given.runRealtimeScan();

    // Assert
    expect(savedScan()).toMatchObject({
      status: SecretScanningScanStatus.Completed,
      metadata: { completed: true }
    });
    expect(state.findings.size).toBe(1);
    expect(given.reportCalls()).toEqual(["report.start", "report.complete"]);
    expect(given.auditedScans()).toEqual([
      expect.objectContaining({ scanType: SecretScanningScanType.Realtime, numberOfSecretsDetected: 3 })
    ]);
    expect(given.completedScans).toEqual([
      {
        projectId: project.projectId,
        orgId: project.orgId,
        type: dataSource.type,
        scanType: SecretScanningScanType.Realtime,
        findingCount: 2
      }
    ]);
    expect(given.events()).toHaveLength(1);
    expect(given.scannerClient.deletedTempFolders).toEqual(given.scannerClient.tempFolders);
  });

  test("should close the report only once the scan's own outcome is saved", async () => {
    // Setup
    const { provider, savedScan, runRealtimeScan } = await setupRealtime();
    const statuses: Record<string, SecretScanningScanStatus> = {};
    const push = provider.calls.push.bind(provider.calls);
    provider.calls.push = (...calls) => {
      calls.forEach(({ method }) => {
        statuses[method] = savedScan().status;
      });
      return push(...calls);
    };

    // Action
    await runRealtimeScan();

    // Assert
    expect(statuses).toMatchObject({
      "report.start": SecretScanningScanStatus.Scanning,
      "report.complete": SecretScanningScanStatus.Completed
    });
  });

  test("should report the findings an earlier scan matched in covered commits", async () => {
    // Setup
    const { seed, resource, provider, runRealtimeScan } = await setupRealtime();
    const finding = await seed.locatedFinding(await seed.scan({ resourceId: resource.id }));
    provider.changeDetails = {
      scannedCommitCount: 1,
      totalCommitCount: 2,
      covered: { commitShas: [COMMITS[0]], fingerprints: [finding.fingerprint] },
      oversizedFiles: [],
      truncatedCommitShas: []
    };

    // Action
    await runRealtimeScan();

    // Assert
    expect(provider.callsTo("report.complete")).toEqual([
      { findings: [expect.objectContaining({ id: finding.id, isNew: false })], details: provider.changeDetails }
    ]);
  });

  test("should record the findings it reopened", async () => {
    // Setup
    const { provider, seedResolvedFinding, resource, auditedFindings, runRealtimeScan } = await setupRealtime();
    const reopened = await seedResolvedFinding(matchOf("one"));
    provider.changeFindings = [matchOf("one")];

    // Action
    await runRealtimeScan();

    // Assert
    expect(auditedFindings()).toEqual([
      {
        findingId: reopened.id,
        findingRule: reopened.rule,
        resourceId: resource.id,
        resourceName: resource.name,
        status: SecretScanningFindingStatus.Unresolved
      }
    ]);
  });

  test("should fail the scan, then its report, alert and throw when the scan fails", async () => {
    // Setup
    const { provider, savedScan, events, auditedScans, scannerClient, runRealtimeScan } = await setupRealtime();
    provider.failures.set("scanChanges", new Error("GitHub is down"));

    // Action
    const result = runRealtimeScan();

    // Assert
    await expect(result).rejects.toThrow("GitHub is down");
    expect(savedScan()).toMatchObject({ status: SecretScanningScanStatus.Failed, statusMessage: "GitHub is down" });
    expect(provider.callsTo("report.fail")).toEqual([{ reason: "GitHub is down" }]);
    expect(events()).toEqual([expect.objectContaining({ type: SecretScanningAlertEvent.ScanFailed })]);
    expect(auditedScans()).toEqual([expect.objectContaining({ scanStatus: SecretScanningScanStatus.Failed })]);
    expect(scannerClient.deletedTempFolders).toEqual(scannerClient.tempFolders);
  });

  test("should leave the report to whoever closed the scan while it ran", async () => {
    // Setup
    const { state, provider, closeScanElsewhere, reportCalls, ...given } = await setupRealtime();
    provider.changeFindings = [matchOf("one")];
    const scanChanges = provider.scanChanges.bind(provider);
    provider.scanChanges = async (input) => {
      closeScanElsewhere();
      return scanChanges(input);
    };

    // Action
    await given.runRealtimeScan();

    // Assert
    expect(state.findings.size).toBe(1);
    expect(given.savedScan()).toMatchObject({ status: SecretScanningScanStatus.Failed, metadata: { created: true } });
    expect(reportCalls()).toEqual(["report.start"]);
    expect(given.auditedScans()).toEqual([]);
    expect(given.completedScans).toEqual([]);
    expect(given.events()).toEqual([]);
  });

  test("should neither scan nor report a scan already closed", async () => {
    // Setup
    const { scan, provider, savedScan, reportCalls, runRealtimeScan } = await setupRealtime({
      status: SecretScanningScanStatus.Failed
    });

    // Action
    await runRealtimeScan();

    // Assert
    expect(savedScan()).toEqual(scan);
    expect(provider.callsTo("scanChanges")).toEqual([]);
    expect(reportCalls()).toEqual([]);
  });

  test("should cancel the report when the data source is gone", async () => {
    // Setup
    const { state, dataSource, resource, scan, scannerClient, reportCalls, runRealtimeScan } = await setupRealtime();
    state.deleteDataSource(dataSource.id);

    // Action
    await runRealtimeScan();

    // Assert
    expect(reportCalls()).toEqual(["report.cancel"]);
    expect(scannerClient.tempFolders).toEqual([]);
    expect(loggedLines()).toEqual([
      `secretScanningV2Queue: Diff Scan aborted, scan no longer exists [dataSourceId=${dataSource.id}] [scanId=${scan.id}] [resourceId=${resource.id}] [jobId=${scan.id}] retryCount=[1/1]`
    ]);
  });

  test("should cancel the report when the data source is deleted while it runs", async () => {
    // Setup
    const { state, dataSource, resource, scan, provider, ...given } = await setupRealtime();
    provider.scanChanges = async () => {
      state.deleteDataSource(dataSource.id);
      throw new Error("insert violates a foreign key");
    };

    // Action
    await given.runRealtimeScan();

    // Assert
    expect(given.reportCalls()).toEqual(["report.start", "report.cancel"]);
    expect(loggedLines().at(-1)).toBe(
      `secretScanningV2Queue: Diff Scan aborted, scan was deleted while running [dataSourceId=${dataSource.id}] [scanId=${scan.id}] [resourceId=${resource.id}] [jobId=${scan.id}] retryCount=[1/1]`
    );
    expect(given.events()).toEqual([]);
  });

  test("should fail a scan that couldn't be prepared and its report, without an alert", async () => {
    // Setup
    const { provider, scannerClient, savedScan, events, runRealtimeScan } = await setupRealtime();
    scannerClient.failures.createTempFolder = new Error("disk is full");

    // Action
    const result = runRealtimeScan();

    // Assert
    await expect(result).rejects.toThrow("disk is full");
    expect(savedScan()).toMatchObject({ status: SecretScanningScanStatus.Failed, statusMessage: "disk is full" });
    expect(provider.callsTo("report.fail")).toEqual([{ reason: "disk is full" }]);
    expect(events()).toEqual([]);
  });

  test("should leave the report of a scan that couldn't be prepared to whoever closed it", async () => {
    // Setup
    const { scan, scannerClient, savedScan, reportCalls, runRealtimeScan } = await setupRealtime({
      status: SecretScanningScanStatus.Completed
    });
    scannerClient.failures.createTempFolder = new Error("disk is full");

    // Action
    const result = runRealtimeScan();

    // Assert
    await expect(result).rejects.toThrow("disk is full");
    expect(savedScan()).toEqual(scan);
    expect(reportCalls()).toEqual([]);
  });

  test("should record the findings it reopened even when something else closed the scan while it ran", async () => {
    // Setup
    const { provider, closeScanElsewhere, seedResolvedFinding, auditedFindings, auditedScans, runRealtimeScan } =
      await setupRealtime();
    const reopened = await seedResolvedFinding(matchOf("one"));
    provider.changeFindings = [matchOf("one")];
    const scanChanges = provider.scanChanges.bind(provider);
    provider.scanChanges = async (input) => {
      closeScanElsewhere();
      return scanChanges(input);
    };

    // Action
    await runRealtimeScan();

    // Assert
    expect(auditedFindings()).toEqual([expect.objectContaining({ findingId: reopened.id })]);
    expect(auditedScans()).toEqual([]);
  });

  test("should read the data source, resource and connection from the primary, and a failed run's scan too", async () => {
    // Setup
    const { dataSourceStore, resourceStore, scanStore, connectionAccessService, provider, runRealtimeScan } =
      await setupRealtime();
    provider.failures.set("scanChanges", new Error("GitHub is down"));
    const reads = recordReads(dataSourceStore, resourceStore, scanStore);

    // Action
    const result = runRealtimeScan();

    // Assert
    await expect(result).rejects.toThrow("GitHub is down");
    expect(reads()).toEqual([[FROM_PRIMARY], [FROM_PRIMARY], [FROM_PRIMARY]]);
    expect(connectionAccessService.calls.map(({ options }) => options)).toEqual([FROM_PRIMARY]);
  });

  test("should compute the blind indexes before the transaction that closes the scan opens", async () => {
    // Setup
    const { state, provider, indexedInTransaction, runRealtimeScan } = await setupRealtime();
    provider.changeFindings = [matchOf("one"), matchOf("two")];

    // Action
    await runRealtimeScan();

    // Assert
    expect(state.findings.size).toBe(2);
    expect(indexedInTransaction).toEqual([false, false]);
  });

  test("should record nothing for a scan that fails after something else closed it", async () => {
    // Setup
    const { provider, closeScanElsewhere, savedScan, reportCalls, events, auditedScans, runRealtimeScan } =
      await setupRealtime();
    provider.scanChanges = async () => {
      closeScanElsewhere();
      throw new Error("GitHub is down");
    };

    // Action
    const result = runRealtimeScan();

    // Assert
    await expect(result).rejects.toThrow("GitHub is down");
    expect(savedScan().statusMessage).toBeNull();
    expect(reportCalls()).toEqual(["report.start"]);
    expect(events()).toEqual([]);
    expect(auditedScans()).toEqual([]);
  });

  test("should throw the reason it couldn't be prepared even when the scan can't be failed either", async () => {
    // Setup
    const { scannerClient, scanOutcome, reportCalls, runRealtimeScan } = await setupRealtime();
    scannerClient.failures.createTempFolder = new Error("disk is full");
    vi.spyOn(scanOutcome, "failScan").mockRejectedValueOnce(new Error("database is gone"));

    // Action
    const result = runRealtimeScan();

    // Assert
    await expect(result).rejects.toThrow("disk is full");
    expect(reportCalls()).toEqual([]);
  });

  test.each([
    {
      content: "[allowlist]",
      expected: { path: "/tmp/fake-infisical-scan-1/infisical-scan.toml", content: "[allowlist]" }
    },
    { content: "", expected: undefined }
  ])(
    "should hand the provider the configuration only when it has content ($content)",
    async ({ content, expected }) => {
      // Setup
      const { project, scanConfigStore, provider, runRealtimeScan } = await setupRealtime();
      await scanConfigStore.save(ScanConfig.create({ projectId: project.projectId, content }));

      // Action
      await runRealtimeScan();

      // Assert
      expect(provider.callsTo("scanChanges")).toEqual([expect.objectContaining({ config: expected })]);
    }
  );
});

describe("ScanExecutionService.drainNotification", () => {
  const notificationFor = (dataSource: TDataSourceRecord) =>
    ({
      dataSource,
      resourceName: "acme/api",
      status: SecretScanningScanStatus.Failed,
      errorMessage: "boom"
    }) as unknown as TNotificationJob;

  test("should hand over a job whose data source exists on the primary", async () => {
    // Setup
    const { service, dataSource, dataSourceStore, notifications } = await setup();
    const findById = vi.spyOn(dataSourceStore, "findById");
    const job = notificationFor(dataSource);

    // Action
    await service.drainNotification(job);

    // Assert
    expect(notifications).toEqual([job]);
    expect(findById).toHaveBeenCalledWith(dataSource.id, { readFrom: ReadFrom.Primary });
  });

  test("should skip a job whose data source was deleted", async () => {
    // Setup
    const { service, state, dataSource, notifications } = await setup();
    state.deleteDataSource(dataSource.id);

    // Action
    await service.drainNotification(notificationFor(dataSource));

    // Assert
    expect(notifications).toEqual([]);
    expect(loggedLines()).toEqual([
      `secretScanningV2Queue: Skipped Status Notification, data source was deleted [dataSourceId=${dataSource.id}] [resourceName=acme/api] [status=failed]`
    ]);
  });
});
