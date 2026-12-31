import { join } from "node:path";

import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError } from "@app/domains/lib/errors";
import type { TConnectionAccessService } from "@app/domains/platform/app-connections/ce/module";
import { logger } from "@app/lib/logger";

import type { DataSource } from "../../models/data-source";
import type { Resource } from "../../models/resource";
import { Scan, type TScanResumePoint } from "../../models/scan";
import { parseScanErrorMessage } from "../../models/scan-error-message";
import type { TFindingLocationRow, TReopenedFinding, TScanMatch } from "../../models/scan-match";
import { DUPLICATE_FULL_SCAN_STATUS_MESSAGE, RESOURCE_SKIPPED_STATUS_MESSAGE } from "../../models/scan-status-messages";
import { SecretScanningScanStatus, SecretScanningScanType } from "../../models/secret-scanning-enums";
import type { TSecretScanningConnectedDataSource } from "../../models/secret-scanning-types";
import type {
  TDataSourceStore,
  TFullScanLeaseCache,
  TResourceStore,
  TScanConfigStore,
  TScannerClient,
  TScannerConfigFile,
  TScanProviderClients,
  TScanReport,
  TScanStore,
  TSecretScanningTransactionRunner
} from "../dependencies";
import type { TFindingRowsBuilder, TToFindingRows } from "../helpers/finding-rows-builder";
import type { LegacyPorts } from "../helpers/legacy-ports";
import { toFindingReopenedAuditEvent, toScanClosedAuditEvent, type TScanAuditRecorder } from "../helpers/scan-audit";
import type { TScanOutcome } from "../helpers/scan-outcome";
import type { TFullScanJob, TJobRun, TNotificationJob, TRealtimeScanJob } from "../helpers/scan-queue-types";
import { FullScanLease } from "./full-scan-lease";

// Runs scan jobs. Each returns when there is nothing left to do, such as when the data source was deleted, and throws to
// have the queue retry; only the last attempt closes the scan as failed.
export type TScanExecutionService = {
  // One at a time per resource. Saves each batch of commits on its own, so an attempt that dies resumes there.
  runFullScan(run: TJobRun<TFullScanJob>): Promise<void>;
  runRealtimeScan(run: TJobRun<TRealtimeScanJob>): Promise<void>;
  // Hands a job a pod of the previous release queued to TSecretScanningLegacyPorts.processNotification. Skips it, with
  // an info log, when the data source is gone from the primary: the notification would link to nothing.
  // Remove it in the next release, with its job type and both email templates.
  drainNotification(job: TNotificationJob): Promise<void>;
};

export type TScanExecutionConfig = {
  // Commits a full scan reads and saves at a time. 0 scans the whole history at once, with nothing to resume from.
  commitBatchSize: number;
};

type TScanTarget = { dataSource: DataSource; resource: Resource; scan: { id: string; type: SecretScanningScanType } };

type TJobLog = { details: string; startedAt: number };

type TFullScanRun = {
  dataSource: DataSource;
  resource: Resource;
  scan: Scan;
  tempFolder: string;
  lease: FullScanLease;
  log: TJobLog;
};

const attemptOf = ({ attemptsMade, attemptLimit }: TJobRun<unknown>) => ({
  label: `retryCount=[${attemptsMade + 1}/${attemptLimit}]`,
  isLast: attemptsMade + 1 === attemptLimit
});

const durationOf = ({ startedAt }: TJobLog) => `durationMs=[${Date.now() - startedAt}]`;

export class ScanExecutionService implements TScanExecutionService {
  constructor(
    private readonly transactionRunner: TSecretScanningTransactionRunner,
    private readonly dataSourceStore: Pick<TDataSourceStore, "findById">,
    private readonly resourceStore: Pick<TResourceStore, "findById" | "saveName">,
    private readonly scanStore: Pick<TScanStore, "findById" | "transition">,
    private readonly scanConfigStore: Pick<TScanConfigStore, "findByProjectId">,
    private readonly fullScanLeaseCache: TFullScanLeaseCache,
    private readonly connectionAccessService: Pick<TConnectionAccessService, "reveal">,
    private readonly scannerClient: TScannerClient,
    private readonly scanProviderClients: TScanProviderClients,
    private readonly findingRowsBuilder: TFindingRowsBuilder,
    private readonly scanOutcome: TScanOutcome,
    private readonly scanAuditRecorder: TScanAuditRecorder,
    private readonly legacyPorts: LegacyPorts,
    private readonly config: TScanExecutionConfig
  ) {}

  async runFullScan(run: TJobRun<TFullScanJob>): Promise<void> {
    const { scanId, resourceId, dataSourceId } = run.data;
    const attempt = attemptOf(run);
    const log = {
      details: `[scanId=${scanId}] [resourceId=${resourceId}] [dataSourceId=${dataSourceId}] [jobId=${run.jobId}] ${attempt.label}`,
      startedAt: Date.now()
    };

    // Read from the primary: a lagging replica would report a just-queued scan as missing, and a job that returns here
    // leaves its scan queued until the stuck scan reaper sends it again.
    const dataSource = await this.dataSourceStore.findById(dataSourceId, { readFrom: ReadFrom.Primary });
    let resource = dataSource && (await this.resourceStore.findById(resourceId, { readFrom: ReadFrom.Primary }));
    const scan = resource && (await this.scanStore.findById(scanId, { readFrom: ReadFrom.Primary }));

    // Deleting a data source cascades to its resources and scans, so a job queued before the delete has nothing left to
    // scan. Completing it rather than throwing keeps retries from holding the worker.
    if (!dataSource || !resource || !scan) {
      logger.info(`secretScanningV2Queue: Full Scan aborted, scan no longer exists ${log.details}`);
      return;
    }

    const tempFolder = await this.scannerClient.createTempFolder();

    // Logged before any work so a `ps` on a saturated worker can be tied back to a scan ID.
    logger.info(
      `secretScanningV2Queue: Full Scan Started ${log.details} [scanType=${scan.type}] [tempFolder=${tempFolder}]`
    );

    const lease = new FullScanLease(this.fullScanLeaseCache, { resourceId, scanId });
    const fullScan = { dataSource, resource, scan, tempFolder, lease, log };

    try {
      const started = await this.startFullScan(fullScan);
      if (!started) return;

      resource = started.resource;
      await this.scanWholeHistory({ ...fullScan, resource }, started.connectedDataSource);
    } catch (error) {
      if (!(await this.scanStore.findById(scanId, { readFrom: ReadFrom.Primary }))) {
        logger.info(`secretScanningV2Queue: Full Scan aborted, scan was deleted while running ${log.details}`);
        return;
      }

      if (attempt.isLast) await this.closeAsFailed({ dataSource, resource, scan }, error);

      logger.error(error, `secretScanningV2Queue: Full Scan Failed ${log.details} ${durationOf(log)}`);
      throw error;
    } finally {
      try {
        await lease.releaseIfHeld();
      } finally {
        await this.scannerClient.deleteTempFolder(tempFolder);
      }
    }
  }

  async runRealtimeScan(run: TJobRun<TRealtimeScanJob>): Promise<void> {
    const { payload, dataSourceId, dataSourceType, resourceId, scanId } = run.data;
    const attempt = attemptOf(run);
    const log = {
      details: `[dataSourceId=${dataSourceId}] [scanId=${scanId}] [resourceId=${resourceId}] [jobId=${run.jobId}] ${attempt.label}`,
      startedAt: Date.now()
    };
    const scan = { id: scanId, type: SecretScanningScanType.Realtime };
    const report = this.scanProviderClients[dataSourceType].getRealtimeScanReport?.(payload);

    let prepared: { dataSource: DataSource; resource: Resource; tempFolder: string } | null;
    try {
      prepared = await this.prepareRealtimeScan({ dataSourceId, resourceId });
    } catch (error) {
      logger.error(error, `secretScanningV2Queue: Diff Scan could not be prepared ${log.details}`);
      if (attempt.isLast) await this.tryCloseUnpreparedScan({ scanId, error, report, log });
      throw error;
    }

    if (!prepared) {
      logger.info(`secretScanningV2Queue: Diff Scan aborted, scan no longer exists ${log.details}`);
      await report?.cancel();
      return;
    }

    const { dataSource, resource, tempFolder } = prepared;

    logger.info(
      `secretScanningV2Queue: Diff Scan Started ${log.details} [scanType=${scan.type}] [tempFolder=${tempFolder}]`
    );

    try {
      await this.scanChanges({ dataSource, resource, scan, payload, tempFolder, report, log });
    } catch (error) {
      if (!(await this.scanStore.findById(scanId, { readFrom: ReadFrom.Primary }))) {
        logger.info(`secretScanningV2Queue: Diff Scan aborted, scan was deleted while running ${log.details}`);
        await report?.cancel();
        return;
      }

      if (attempt.isLast) await this.closeAsFailed({ dataSource, resource, scan }, error, report);

      logger.error(error, `secretScanningV2Queue: Diff Scan Failed ${log.details} ${durationOf(log)}`);
      throw error;
    } finally {
      await this.scannerClient.deleteTempFolder(tempFolder);
    }
  }

  async drainNotification(job: TNotificationJob): Promise<void> {
    const { dataSource, resourceName, status } = job;

    if (!(await this.dataSourceStore.findById(dataSource.id, { readFrom: ReadFrom.Primary }))) {
      logger.info(
        `secretScanningV2Queue: Skipped Status Notification, data source was deleted [dataSourceId=${dataSource.id}] [resourceName=${resourceName}] [status=${status}]`
      );
      return;
    }

    await this.legacyPorts.get().processNotification(job);
  }

  // Null when there is nothing to scan: the scan is closed, here or already. The resource comes back under the name the
  // provider has for it today.
  private async startFullScan({
    dataSource,
    resource,
    scan,
    lease,
    log
  }: TFullScanRun): Promise<{ connectedDataSource: TSecretScanningConnectedDataSource; resource: Resource } | null> {
    if (!(await lease.acquireOrRenew())) {
      await this.scanOutcome.failScan({ scanId: scan.id, statusMessage: DUPLICATE_FULL_SCAN_STATUS_MESSAGE });
      logger.warn(`secretScanningV2Queue: Full Scan Skipped, resource is already being scanned ${log.details}`);
      return null;
    }

    if (!(await this.scanStore.transition(scan.id, Scan.start({ trackProgress: true })))) {
      logger.warn(
        `secretScanningV2Queue: Full Scan skipped, scan was already closed out ${log.details} [scanType=${scan.type}]`
      );
      return null;
    }

    const connectedDataSource = await this.connect(dataSource);

    // The provider can't tell us about a rename, and the clone is by name: a stale one fails, or clones whatever took
    // that name since.
    const resourceName = await this.scanProviderClients[dataSource.type].findResourceName({
      dataSource: connectedDataSource,
      externalId: resource.externalId,
      applyListFilters: scan.appliesListFilters
    });

    if (!resourceName) {
      await this.scanOutcome.failScan({ scanId: scan.id, statusMessage: RESOURCE_SKIPPED_STATUS_MESSAGE });
      logger.warn(`secretScanningV2Queue: Full Scan Skipped, the provider does not list the resource ${log.details}`);
      return null;
    }

    if (resourceName === resource.name) return { connectedDataSource, resource };

    const renamed = resource.rename(resourceName);
    await this.resourceStore.saveName(renamed);
    return { connectedDataSource, resource: renamed };
  }

  private async scanWholeHistory(
    fullScan: TFullScanRun,
    connectedDataSource: TSecretScanningConnectedDataSource
  ): Promise<void> {
    const { dataSource, resource, scan, tempFolder, log } = fullScan;

    const repoPath = await this.scanProviderClients[dataSource.type].cloneResource({
      dataSource: connectedDataSource,
      resourceName: resource.name,
      folder: tempFolder
    });
    const scannerConfig = await this.writeScannerConfig(dataSource.projectId, tempFolder);
    const toFindingRows = await this.findingRowsBuilder.forProject(dataSource.projectId);

    const { isStillOwned, scannedCount } = await this.scanRepository(fullScan, {
      repoPath,
      configPath: scannerConfig?.path,
      toFindingRows
    });

    // A scan the stuck scan reaper already gave up on keeps its failure. Its findings are still saved, since they are
    // real, but the outcome the customer was told about isn't rewritten underneath them.
    const counts = isStillOwned ? await this.scanOutcome.completeFullScan({ dataSource, scanId: scan.id }) : null;

    if (!counts) {
      logger.warn(
        `secretScanningV2Queue: Full Scan finished after the scan was already closed out ${log.details} scannedFindings=[${scannedCount}] ${durationOf(log)}`
      );
      return;
    }

    await this.recordCompletion(fullScan, {
      orgId: connectedDataSource.connection.orgId,
      locationCount: counts.locations,
      secretCount: counts.findings
    });

    logger.info(
      `secretScanningV2Queue: Full Scan Complete ${log.details} findings=[${counts.findings}] scannedFindings=[${scannedCount}] ${durationOf(log)}`
    );
  }

  // `scannedCount` is what this attempt matched, for the logs only: one that resumes never sees the batches an earlier
  // attempt saved.
  private async scanRepository(
    fullScan: TFullScanRun,
    { repoPath, configPath, toFindingRows }: { repoPath: string; configPath?: string; toFindingRows: TToFindingRows }
  ): Promise<{ isStillOwned: boolean; scannedCount: number }> {
    const { resource, scan, tempFolder, log } = fullScan;
    const saveBatch = async (matches: TScanMatch[], batchEnd?: TScanResumePoint) =>
      this.saveBatch(fullScan, await toFindingRows(matches), batchEnd);

    const sizeMb = await this.scannerClient.assertClonedSizeWithinLimit({
      resourceName: resource.name,
      repoPath
    });
    logger.info(`secretScanningV2Queue: Full Scan Cloned ${log.details} repoSizeMb=[${sizeMb ?? "unknown"}]`);

    if (!(await this.scannerClient.hasCommits(repoPath))) {
      logger.info(`secretScanningV2Queue: Full Scan found no commits, completing ${log.details}`);
      return { isStillOwned: true, scannedCount: 0 };
    }

    const { commitBatchSize } = this.config;

    if (!commitBatchSize) {
      const matches = await this.scannerClient.scanHistory({
        repoPath,
        findingsPath: join(tempFolder, "findings.json"),
        configPath
      });
      return { isStillOwned: await saveBatch(matches), scannedCount: matches.length };
    }

    const plan = await this.scannerClient.planCommitBatches({
      repoPath,
      batchSize: commitBatchSize,
      resumePoint: scan.resumePoint
    });
    logger.info(
      `secretScanningV2Queue: Full Scan Planned ${log.details} totalCommits=[${plan.totalCommits}] batches=[${plan.batches.length}] batchSize=[${commitBatchSize}] resumed=[${plan.resumed}]`
    );

    let scannedCount = 0;
    for (const [index, batch] of plan.batches.entries()) {
      // eslint-disable-next-line no-await-in-loop
      const matches = await this.scannerClient.scanHistory({
        repoPath,
        findingsPath: join(tempFolder, `findings-${index}.json`),
        configPath,
        batch
      });
      scannedCount += matches.length;

      const batchEnd = { lastScannedCommit: batch.lastCommit, lastScannedCommitDigest: batch.prefixDigest };
      // eslint-disable-next-line no-await-in-loop
      if (!(await saveBatch(matches, batchEnd))) return { isStillOwned: false, scannedCount };

      logger.info(
        `secretScanningV2Queue: Full Scan Batch Complete ${log.details} batch=[${index + 1}/${plan.batches.length}] findings=[${matches.length}] ${durationOf(log)}`
      );
    }

    return { isStillOwned: true, scannedCount };
  }

  // The batch's findings and the commit it reached are saved together before the next one is scanned, so a worker killed
  // mid-scan resumes from there rather than reading history again. Returns whether this run still owns the scan and its
  // lease.
  private async saveBatch(
    { dataSource, resource, scan, lease, log }: TFullScanRun,
    rows: TFindingLocationRow[],
    batchEnd?: TScanResumePoint
  ): Promise<boolean> {
    const { isStillScanning, reopenedFindings } = await this.transactionRunner.run(async ({ stores }) => {
      const persisted = rows.length
        ? await stores.findingStore.persistLocations({
            projectId: dataSource.projectId,
            resourceId: resource.id,
            scanId: scan.id,
            rows
          })
        : undefined;

      return {
        isStillScanning: await stores.scanStore.transition(scan.id, Scan.recordProgress(batchEnd)),
        reopenedFindings: persisted?.reopenedFindings ?? []
      };
    });

    // The batch is saved even when the scan was taken from this run, so what it reopened did happen.
    await this.recordReopened({ dataSource, resource }, reopenedFindings);

    if (!isStillScanning) return false;

    // Renewed as progress is saved, so the lease outlives a scan of any length without a timer of its own. Losing it
    // means another scan of this resource has taken over.
    const isLeaseHeld = await lease.acquireOrRenew();
    if (!isLeaseHeld) {
      logger.warn(`secretScanningV2Queue: Full Scan lost its lease on the resource ${log.details}`);
    }

    return isLeaseHeld;
  }

  // Null when the data source or the resource was deleted.
  private async prepareRealtimeScan({ dataSourceId, resourceId }: { dataSourceId: string; resourceId: string }) {
    // From the primary for the same reason as a full scan: a lagging replica would drop a scan that was just queued.
    const dataSource = await this.dataSourceStore.findById(dataSourceId, { readFrom: ReadFrom.Primary });
    const resource = dataSource && (await this.resourceStore.findById(resourceId, { readFrom: ReadFrom.Primary }));
    if (!dataSource || !resource) return null;

    return { dataSource, resource, tempFolder: await this.scannerClient.createTempFolder() };
  }

  // Nothing sends a realtime scan again, so its last attempt closes it here rather than leaving it queued. If even that
  // fails, the stuck scan reaper fails it later.
  private async tryCloseUnpreparedScan({
    scanId,
    error,
    report,
    log
  }: {
    scanId: string;
    error: unknown;
    report?: TScanReport;
    log: TJobLog;
  }): Promise<void> {
    const statusMessage = parseScanErrorMessage(error);

    try {
      if (await this.scanOutcome.failScan({ scanId, statusMessage })) await report?.fail({ reason: statusMessage });
    } catch (closeError) {
      logger.error(closeError, `secretScanningV2Queue: Failed to mark unprepared diff scan as failed ${log.details}`);
    }
  }

  private async scanChanges({
    dataSource,
    resource,
    scan,
    payload,
    tempFolder,
    report,
    log
  }: TScanTarget & {
    payload: TRealtimeScanJob["payload"];
    tempFolder: string;
    report?: TScanReport;
    log: TJobLog;
  }): Promise<void> {
    if (!(await this.scanStore.transition(scan.id, Scan.start({ trackProgress: false })))) {
      logger.warn(
        `secretScanningV2Queue: Diff Scan skipped, scan was already closed out ${log.details} [scanType=${scan.type}]`
      );
      return;
    }

    await report?.start();

    const connectedDataSource = await this.connect(dataSource);
    const { findings: matches, details } = await this.scanProviderClients[dataSource.type].scanChanges({
      dataSource: connectedDataSource,
      resourceName: resource.name,
      payload,
      config: await this.writeScannerConfig(dataSource.projectId, tempFolder)
    });

    const toFindingRows = await this.findingRowsBuilder.forProject(dataSource.projectId);
    const { scannedLocations, reopenedFindings, counts } = await this.scanOutcome.completeRealtimeScan({
      dataSource,
      resourceId: resource.id,
      scanId: scan.id,
      rows: await toFindingRows(matches),
      covered: details?.covered,
      getMetadata: report && ((findings) => report.getCompletedScanMetadata({ findings, details }))
    });

    await this.recordReopened({ dataSource, resource }, reopenedFindings);

    if (!counts) {
      logger.warn(
        `secretScanningV2Queue: Diff Scan finished after the scan was already closed out ${log.details} findings=[${matches.length}] ${durationOf(log)}`
      );
      return;
    }

    await report?.complete({ findings: scannedLocations, details });

    await this.recordCompletion(
      { dataSource, resource, scan },
      {
        orgId: connectedDataSource.connection.orgId,
        locationCount: counts.locations,
        secretCount: matches.length
      }
    );

    logger.info(
      `secretScanningV2Queue: Diff Scan Complete ${log.details} findings=[${matches.length}] ${durationOf(log)}`
    );
  }

  private async connect(dataSource: DataSource): Promise<TSecretScanningConnectedDataSource> {
    const connection =
      dataSource.connectionId &&
      (await this.connectionAccessService.reveal<TSecretScanningConnectedDataSource["connection"]>(
        dataSource.connectionId,
        { readFrom: ReadFrom.Primary }
      ));
    if (!connection) {
      throw new EntityNotFoundError({
        message: `The App Connection of Data Source "${dataSource.name}" was deleted.`
      });
    }

    return dataSource.connectedWith(connection);
  }

  // Undefined when the project's scans run with the scanner's own rules.
  private async writeScannerConfig(projectId: string, folder: string): Promise<TScannerConfigFile | undefined> {
    const content = (await this.scanConfigStore.findByProjectId(projectId))?.customContent;
    return content ? this.scannerClient.writeConfig({ folder, content }) : undefined;
  }

  private async closeAsFailed(target: TScanTarget, error: unknown, report?: TScanReport): Promise<void> {
    const { dataSource, resource, scan } = target;
    const statusMessage = parseScanErrorMessage(error);

    if (!(await this.scanOutcome.failScan({ scanId: scan.id, statusMessage, alertDataSource: dataSource }))) return;

    await report?.fail({ reason: statusMessage });
    await this.scanAuditRecorder.record(dataSource.projectId, [
      toScanClosedAuditEvent({ dataSource, resource, scan, status: SecretScanningScanStatus.Failed })
    ]);
  }

  // Only for a scan this run closed, so a retried job can't count it twice.
  private async recordCompletion(
    { dataSource, resource, scan }: TScanTarget,
    { orgId, locationCount, secretCount }: { orgId: string; locationCount: number; secretCount: number }
  ): Promise<void> {
    this.legacyPorts.get().recordScanCompleted({
      projectId: dataSource.projectId,
      orgId,
      type: dataSource.type,
      scanType: scan.type,
      findingCount: locationCount
    });

    await this.scanAuditRecorder.record(dataSource.projectId, [
      toScanClosedAuditEvent({ dataSource, resource, scan, status: SecretScanningScanStatus.Completed, secretCount })
    ]);
  }

  private async recordReopened(
    { dataSource, resource }: Pick<TScanTarget, "dataSource" | "resource">,
    findings: TReopenedFinding[]
  ): Promise<void> {
    await this.scanAuditRecorder.record(
      dataSource.projectId,
      findings.map((finding) => toFindingReopenedAuditEvent(finding, resource))
    );
  }
}
