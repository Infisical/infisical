import { randomUUID } from "node:crypto";

import type { Knex } from "knex";
import { z } from "zod";

import { ProjectType, TableName } from "@app/db/schemas";
import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { TransactionRunner } from "@app/domains/lib/transactions";
import { FakeAuditLogRecorderService } from "@app/domains/platform/audit-log-core/ce/testing/fake-audit-log-recorder-service";
import { EventResultStatus, EventsModule, type TEventEmitterService } from "@app/domains/platform/events/ce/module";
import { FakeKmsCore } from "@app/domains/platform/kms-core/ce/testing/fake-kms-core";
import { FakeProjectsService } from "@app/domains/platform/projects/ce/testing/fake-projects-service";

import { FullScanLeaseCache } from "../../data-access/full-scan-lease-cache";
import type { TScanMatch } from "../../models/scan-match";
import { SecretScanningAlertEvent } from "../../models/secret-scanning-alert-defaults";
import { SECRET_SCANNING_DATA_SOURCE_CONNECTION_MAP } from "../../models/secret-scanning-connection-map";
import {
  SecretScanningDataSource,
  SecretScanningFindingSeverity,
  SecretScanningScanStatus
} from "../../models/secret-scanning-enums";
import { FakeConnectionAccessService } from "../../testing/fake-connection-access-service";
import { FakeScanProviderClient } from "../../testing/fake-scan-provider-client";
import { FakeScannerClient } from "../../testing/fake-scanner-client";
import {
  buildTransactionStores,
  postgresSecretScanningStoresFixture
} from "../../testing/postgres-secret-scanning-stores-fixture";
import { buildScenario } from "../../testing/secret-scanning-stores-fixture";
import type { TSecretScanningStores } from "../dependencies";
import { FindingRowsBuilder } from "../helpers/finding-rows-builder";
import { LegacyPorts } from "../helpers/legacy-ports";
import { ScanAuditRecorder } from "../helpers/scan-audit";
import { ScanOutcome } from "../helpers/scan-outcome";
import { StuckScansService } from "../stuck-scans/service";
import { ScanExecutionService } from "./service";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

vi.mock("@app/lib/config/env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/config/env")>()),
  getConfig: vi.fn(() => ({})),
  getSecretScanningScanBudgetMs: vi.fn(() => 90_000)
}));

const COMMITS = ["a", "b", "c", "d", "e"].map((letter) => letter.repeat(40));
const ONE_HOUR_MS = 60 * 60 * 1000;

const matchOf = (secretValue: string, commit: string): TScanMatch => ({
  fingerprint: `${commit}:config.yml:generic-api-key:1:1`,
  rule: "generic-api-key",
  severity: SecretScanningFindingSeverity.High,
  details: { commit },
  secretValue
});

// What the scanner CLI reported for a token planted in a cloned repository, with the token itself replaced.
const reportedMatch = (commit: string): TScanMatch => ({
  fingerprint: `${commit}:config.yml:github-pat:2:10`,
  rule: "github-pat",
  severity: SecretScanningFindingSeverity.High,
  details: {
    description:
      "Uncovered a GitHub Personal Access Token, potentially leading to unauthorized repository access and sensitive content exposure.",
    startLine: 2,
    endLine: 2,
    startColumn: 10,
    endColumn: 49,
    file: "config.yml",
    symlinkFile: "",
    commit,
    entropy: 4.6841836,
    author: "Dev",
    email: "dev@example.com",
    date: "2026-12-31T22:59:22Z",
    message: "add config",
    tags: [],
    ruleID: "github-pat",
    fingerprint: `${commit}:config.yml:github-pat:2`,
    link: ""
  },
  secretValue: "planted-token"
});

// Every test has the database to itself, so any lock wait in it is the one the test caused.
const waitForLockWait = (db: Knex) =>
  vi.waitFor(
    async () => {
      const { rows } = await db.raw<{ rows: unknown[] }>(
        "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'"
      );
      expect(rows.length).toBeGreaterThan(0);
    },
    { timeout: 10_000 }
  );

describe("ScanExecutionService on Postgres", () => {
  const h = setupIntegration();

  const setup = async () => {
    const fixture = await postgresSecretScanningStoresFixture(h);
    const given = buildScenario(fixture);
    const project = await fixture.newProject();
    const dataSource = await given.dataSource({ project });
    const resource = await given.resource({ dataSourceId: dataSource.id, externalId: "42" });
    const scan = await given.scan({
      resourceId: resource.id,
      status: SecretScanningScanStatus.Queued,
      createdAt: new Date(Date.now() - 2 * ONE_HOUR_MS)
    });

    const events = new EventsModule({
      db: h.db,
      queueService: {} as never,
      cronJob: {} as never,
      isSecondaryInstance: false,
      isGeneralWorkerRunModeEnabled: false,
      isTelemetryEnabled: false
    });
    const consumer = `it-secret-scanning-${randomUUID().slice(0, 8)}`;
    events.registerConsumer({
      name: consumer,
      dataSchema: z.unknown(),
      subscribesTo: () => true,
      handle: async (received) => received.map(({ id }) => ({ id, status: EventResultStatus.Delivered }))
    });
    const emittedTypes = async () =>
      (await h.db(TableName.EventOutbox).where({ consumer }).select<{ eventType: string }[]>("eventType")).map(
        ({ eventType }) => eventType
      );

    const projectsService = new FakeProjectsService();
    projectsService.rows.set(project.projectId, {
      id: project.projectId,
      name: "project",
      slug: "project",
      orgId: project.orgId,
      type: ProjectType.SecretScanning,
      enforceEncryptedSecretManagerSecretMetadata: false
    });
    const connectionAccessService = new FakeConnectionAccessService();
    connectionAccessService.add({
      id: dataSource.connectionId!,
      orgId: project.orgId,
      app: SECRET_SCANNING_DATA_SOURCE_CONNECTION_MAP[SecretScanningDataSource.GitHub]
    });
    const providerClients = {
      [SecretScanningDataSource.GitHub]: new FakeScanProviderClient(SecretScanningDataSource.GitHub),
      [SecretScanningDataSource.GitLab]: new FakeScanProviderClient(SecretScanningDataSource.GitLab),
      [SecretScanningDataSource.Bitbucket]: new FakeScanProviderClient(SecretScanningDataSource.Bitbucket)
    };
    providerClients[SecretScanningDataSource.GitHub].resources = [{ externalId: "42", name: resource.name }];
    const scannerClient = new FakeScannerClient();
    scannerClient.commits = COMMITS;

    const { stores } = fixture;
    const transactionRunner = new TransactionRunner<TSecretScanningStores>(h.db, buildTransactionStores);
    const auditLogRecorderService = new FakeAuditLogRecorderService();
    const legacyPorts = new LegacyPorts();
    legacyPorts.register({
      processNotification: async () => undefined,
      recordScanCompleted: () => undefined,
      actorContextService: { system: async ({ orgId }) => ({ org: { id: orgId } }) as never }
    });
    const scanAuditRecorder = new ScanAuditRecorder(projectsService, auditLogRecorderService, (input) =>
      legacyPorts.get().actorContextService.system(input)
    );

    const outcomeEmittingWith = (eventEmitterService: Pick<TEventEmitterService, "within">) =>
      new ScanOutcome(transactionRunner, projectsService, eventEmitterService);
    const executionWith = (scanOutcome: ScanOutcome) =>
      new ScanExecutionService(
        transactionRunner,
        stores.dataSourceStore,
        stores.resourceStore,
        stores.scanStore,
        stores.scanConfigStore,
        new FullScanLeaseCache(new InMemoryKeyStore()),
        connectionAccessService,
        scannerClient,
        providerClients,
        new FindingRowsBuilder(projectsService, new FakeKmsCore().kmsDataKeyService),
        scanOutcome,
        scanAuditRecorder,
        legacyPorts,
        { commitBatchSize: 2 }
      );
    const stuckScansWith = (scanOutcome: ScanOutcome) =>
      new StuckScansService(
        stores.dataSourceStore,
        stores.scanStore,
        { enqueueFullScan: async () => undefined },
        providerClients,
        scanOutcome,
        scanAuditRecorder,
        { stuckScanTimeoutMs: ONE_HOUR_MS }
      );
    const runOf = (attemptsMade: number) => ({
      jobId: scan.id,
      data: { scanId: scan.id, resourceId: resource.id, dataSourceId: dataSource.id },
      attemptsMade,
      attemptLimit: 3
    });
    const savedScan = async () => (await stores.scanStore.findById(scan.id))!.toJSON();
    const startScan = () =>
      h.db(TableName.SecretScanningScan).where({ id: scan.id }).update({ status: SecretScanningScanStatus.Scanning });

    return {
      stores,
      dataSource,
      scan,
      scannerClient,
      eventEmitterService: events.eventEmitterService,
      emittedTypes,
      outcomeEmittingWith,
      executionWith,
      stuckScansWith,
      runOf,
      savedScan,
      startScan,
      auditLogRecorderService
    };
  };

  // Emits for real, after running `beforeEmit` inside the transaction that closes the scan.
  const emittingAfter = (
    eventEmitterService: TEventEmitterService,
    beforeEmit: () => Promise<void>
  ): Pick<TEventEmitterService, "within"> => ({
    within: (tx) => ({
      emit: async (events) => {
        await beforeEmit();
        await eventEmitterService.within(tx).emit(events);
      }
    })
  });

  test("should save each batch, resume a retry where the last one stopped, and close the scan", async () => {
    // Setup
    const { stores, scan, scannerClient, eventEmitterService, emittedTypes, ...given } = await setup();
    const service = given.executionWith(given.outcomeEmittingWith(eventEmitterService));
    const scanHistory = vi
      .spyOn(scannerClient, "scanHistory")
      .mockResolvedValueOnce([matchOf("one", COMMITS[0])])
      .mockRejectedValueOnce(new Error("killed"));
    await expect(service.runFullScan(given.runOf(0))).rejects.toThrow("killed");
    const interrupted = { scan: await given.savedScan(), counts: await stores.findingStore.countByScanId(scan.id) };
    scanHistory.mockResolvedValueOnce([reportedMatch(COMMITS[2])]).mockResolvedValueOnce([matchOf("one", COMMITS[4])]);

    // Action
    await service.runFullScan(given.runOf(1));

    // Assert
    expect(interrupted.scan).toMatchObject({
      status: SecretScanningScanStatus.Scanning,
      lastScannedCommit: COMMITS[1]
    });
    expect(interrupted.counts.findings).toBe(1);
    expect(scanHistory.mock.calls.slice(2).map(([{ batch }]) => batch?.lastCommit)).toEqual([COMMITS[3], COMMITS[4]]);
    expect(await given.savedScan()).toMatchObject({
      status: SecretScanningScanStatus.Completed,
      lastScannedCommit: COMMITS[4]
    });
    expect(await stores.findingStore.countByScanId(scan.id)).toMatchObject({ locations: 3, findings: 2 });
    const { fingerprint, details } = reportedMatch(COMMITS[2]);
    expect(await h.db(TableName.SecretScanningFindingLocation).where({ fingerprint }).first("details")).toEqual({
      details
    });
    expect(await emittedTypes()).toEqual([SecretScanningAlertEvent.SecretsDetected]);
  });

  test("should neither close a scan nor keep its findings or alert when the alert can't be saved", async () => {
    // Setup
    const { stores, dataSource, scan, eventEmitterService, emittedTypes, savedScan, ...given } = await setup();
    await given.startScan();
    const scanOutcome = given.outcomeEmittingWith({
      within: (tx) => ({
        emit: async (events) => {
          await eventEmitterService.within(tx).emit(events);
          throw new Error("connection lost");
        }
      })
    });
    const row = { ...matchOf("one", COMMITS[0]), secretFindingBlindIndex: "blind-index" };

    // Action
    const result = scanOutcome.completeRealtimeScan({
      dataSource,
      resourceId: scan.resourceId,
      scanId: scan.id,
      rows: [row],
      getMetadata: () => ({ completed: true })
    });

    // Assert
    await expect(result).rejects.toThrow("connection lost");
    expect(await savedScan()).toMatchObject({
      status: SecretScanningScanStatus.Scanning,
      completedAt: null,
      metadata: null
    });
    expect(await stores.findingStore.countByScanId(scan.id)).toMatchObject({ locations: 0, findings: 0 });
    expect(await emittedTypes()).toEqual([]);
  });

  test("should keep the worker's outcome when the reaper gives up on the scan as it completes", async () => {
    // Setup
    const { dataSource, scan, eventEmitterService, emittedTypes, ...given } = await setup();
    await given.startScan();
    const stuckScans = given.stuckScansWith(given.outcomeEmittingWith(eventEmitterService));
    let reaping: Promise<void> | undefined;
    const workerOutcome = given.outcomeEmittingWith(
      emittingAfter(eventEmitterService, async () => {
        reaping = stuckScans.recoverStuckScans();
        await waitForLockWait(h.db);
      })
    );

    // Action
    const { counts } = await workerOutcome.completeRealtimeScan({
      dataSource,
      resourceId: scan.resourceId,
      scanId: scan.id,
      rows: [{ ...matchOf("one", COMMITS[0]), secretFindingBlindIndex: "blind-index" }]
    });
    await reaping;

    // Assert
    expect(counts).toMatchObject({ findings: 1 });
    expect((await given.savedScan()).status).toBe(SecretScanningScanStatus.Completed);
    expect(await emittedTypes()).toEqual([SecretScanningAlertEvent.SecretsDetected]);
    expect(given.auditLogRecorderService.recorded).toEqual([]);
  });

  test("should keep the reaper's outcome when the worker completes the scan as it is given up on", async () => {
    // Setup
    const { dataSource, scan, eventEmitterService, emittedTypes, auditLogRecorderService, ...given } = await setup();
    await given.startScan();
    const workerOutcome = given.outcomeEmittingWith(eventEmitterService);
    let completing: ReturnType<typeof workerOutcome.completeFullScan> | undefined;
    const stuckScans = given.stuckScansWith(
      given.outcomeEmittingWith(
        emittingAfter(eventEmitterService, async () => {
          completing = workerOutcome.completeFullScan({ dataSource, scanId: scan.id });
          await waitForLockWait(h.db);
        })
      )
    );

    // Action
    await stuckScans.recoverStuckScans();

    // Assert
    expect(await completing).toBeNull();
    expect((await given.savedScan()).status).toBe(SecretScanningScanStatus.Failed);
    expect(await emittedTypes()).toEqual([SecretScanningAlertEvent.ScanFailed]);
    expect(auditLogRecorderService.recorded).toHaveLength(1);
  });
});
