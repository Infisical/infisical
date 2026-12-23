import { Knex } from "knex";
import { z } from "zod";

import { TPkiDiscoveryConfigs, TPkiDiscoveryScanHistory } from "@app/db/schemas";
import { crypto } from "@app/lib/crypto/cryptography";
import { logger } from "@app/lib/logger";
import { retryWithBackoff } from "@app/lib/retry";
import { TTelemetryServiceFactory } from "@app/services/telemetry/telemetry-service";
import { PostHogEventTypes } from "@app/services/telemetry/telemetry-types";

import { TAbandonedClaim, TPkiDiscoveryConfigDALFactory } from "./pki-discovery-config-dal";
import { TPkiDiscoveryScanHistoryDALFactory } from "./pki-discovery-scan-history-dal";
import { PkiDiscoveryScanStatus, PkiDiscoveryType } from "./pki-discovery-types";

export const DB_SHORT_VARCHAR_LIMIT = 255;
export const DB_VARCHAR_LIMIT = 4096;
// 0.5 to 8 seconds apart, about 15 in all: long enough for a dropped connection or a database failover.
const FAIL_SCAN_RETRIES = 5;
const FAIL_SCAN_RETRY_BASE_MS = 500;

export enum PkiDiscoveryScannedTargetStatus {
  Complete = "complete",
  Partial = "partial",
  Failed = "failed",
  Ignored = "ignored"
}

// Only AWS Certificate Manager scans record scanned targets: one per connection and region.
export const PkiDiscoveryScannedTargetSchema = z.object({
  connectionName: z.string().describe("The name of the connection that covered this target."),
  accountId: z
    .string()
    .nullable()
    .describe(
      "The AWS account the connection reached, or null when the connection failed before its account was known."
    ),
  region: z.string().describe("The AWS region of this target."),
  status: z
    .nativeEnum(PkiDiscoveryScannedTargetStatus)
    .describe(
      "complete when the whole region was read and saved, partial when some of it could not be read or saved, failed when it could not be read, and ignored when it was read but the job changed during the scan, so its results were not saved."
    ),
  readBy: z
    .string()
    .nullable()
    .optional()
    .describe(
      "The connection that read this account and region in the same scan, when this connection reused its read instead of reading the region itself."
    )
});

export type TPkiDiscoveryScannedTarget = z.infer<typeof PkiDiscoveryScannedTargetSchema>;

export const MAX_SCANNED_TARGETS_IN_RESPONSE = 50;

const SCANNED_TARGET_STATUS_ORDER: Record<PkiDiscoveryScannedTargetStatus, number> = {
  [PkiDiscoveryScannedTargetStatus.Failed]: 0,
  [PkiDiscoveryScannedTargetStatus.Partial]: 1,
  [PkiDiscoveryScannedTargetStatus.Ignored]: 2,
  [PkiDiscoveryScannedTargetStatus.Complete]: 3
};

// A job can cover 100 connections in every region, and the scan list is polled while a scan runs, so a response
// carries only the targets worth showing (failed and partial first). targetsScannedCount is the total.
export const summarizeScannedTargets = <T extends { scannedTargets?: TPkiDiscoveryScannedTarget[] | null }>(
  scan: T
): T => {
  const targets = scan.scannedTargets;
  if (!targets) return { ...scan, scannedTargets: null };
  const shown = targets
    .map((target, index) => ({ target, index }))
    .sort(
      (a, b) =>
        SCANNED_TARGET_STATUS_ORDER[a.target.status] - SCANNED_TARGET_STATUS_ORDER[b.target.status] || a.index - b.index
    )
    .slice(0, MAX_SCANNED_TARGETS_IN_RESPONSE)
    .map(({ target }) => target);
  return { ...scan, scannedTargets: shown };
};

export const truncateString = (value: string | null | undefined, maxLength: number): string | null => {
  if (value === null || value === undefined) {
    return null;
  }
  if (value.length <= maxLength) {
    return value;
  }
  const truncationSuffix = "... (truncated)";
  return value.substring(0, maxLength - truncationSuffix.length) + truncationSuffix;
};

type TScanRunDeps = {
  pkiDiscoveryConfigDAL: Pick<
    TPkiDiscoveryConfigDALFactory,
    "transaction" | "updateById" | "recordScanOutcome" | "findById" | "findByIdForUpdate" | "primaryNode"
  >;
  pkiDiscoveryScanHistoryDAL: Pick<
    TPkiDiscoveryScanHistoryDALFactory,
    "create" | "findById" | "updateById" | "deleteById"
  >;
};

export const IN_FLIGHT_SCAN_STATUSES: string[] = [PkiDiscoveryScanStatus.Pending, PkiDiscoveryScanStatus.Running];

// An ACM scan, the longest of any type, stops reading after 16 hours (ACM_READ_TIME_LIMIT_MS) and then only writes what
// it read. Under a day, so the daily pass picks up a scan the pass before it started and lost.
const LONGEST_SCAN_MS = 20 * 60 * 60 * 1000;

// A Pending or Running scan queued at or before this is lost: its worker died before writing a result. If it is alive after
// all, two can run: an installation keeps what the later one wrote, and is never removed for the earlier one, and the
// job shows only the later one's outcome (recordScanOutcome).
export const lostScanCutoff = () => new Date(Date.now() - LONGEST_SCAN_MS);

export type TScanState = Pick<TPkiDiscoveryConfigs, "lastScanStatus" | "lastScanQueuedAt" | "updatedAt">;

// updatedAt only stands in for a scan started by a release without lastScanQueuedAt: every write to the job moves it, even
// a gateway's deletion. The DAL's SCAN_QUEUED_AT is the same rule in SQL.
export const scanQueuedAt = ({ lastScanQueuedAt, updatedAt }: Omit<TScanState, "lastScanStatus">) =>
  lastScanQueuedAt ?? updatedAt;

export const isScanInFlight = (job: TScanState) =>
  IN_FLIGHT_SCAN_STATUSES.includes(job.lastScanStatus ?? "") && scanQueuedAt(job) > lostScanCutoff();

// Longer than any claim takes to reach the queue.
const CLAIM_QUEUEING_MS = 60 * 1000;

type THasQueuedScan = (discoveryId: string, claimedAt: Date) => Promise<boolean>;

// Whether no queue job is left to run a job's Pending claim: a process died between the claim and the queue add, or a run
// couldn't record its failure. Any doubt answers no. The claim's age is counted from updatedAt too, because the previous
// release claims without writing lastScanQueuedAt; a claim that never had one isn't told apart, so it is never abandoned.
const findAbandonedClaim = async (
  job: TScanState & { id: string },
  hasQueuedScan: THasQueuedScan
): Promise<TAbandonedClaim | null> => {
  const claimedAt = job.lastScanQueuedAt;
  if (job.lastScanStatus !== PkiDiscoveryScanStatus.Pending || !claimedAt) return null;
  const unchangedSince = new Date(Date.now() - CLAIM_QUEUEING_MS);
  if (claimedAt > unchangedSince || job.updatedAt > unchangedSince) return null;
  try {
    return (await hasQueuedScan(job.id, claimedAt)) ? null : { discoveryId: job.id, claimedAt, unchangedSince };
  } catch (error) {
    logger.error(error, `Failed to look up a queued PKI discovery scan [discoveryId=${job.id}]`);
    return null;
  }
};

// The one answer to which scans are in flight, for scan-state, the job responses, Run scan and the daily pass. Takes the
// jobs isScanInFlight picked. The queue is read only for a claim old enough to be abandoned, so polling stays cheap.
export const splitAbandonedClaims = async <T extends TScanState & { id: string }>(
  scans: T[],
  hasQueuedScan: THasQueuedScan
) => {
  const claims = await Promise.all(scans.map((scan) => findAbandonedClaim(scan, hasQueuedScan)));
  return {
    inFlight: scans.filter((_scan, index) => !claims[index]),
    abandonedClaims: claims.filter((claim) => claim !== null)
  };
};

// Differs after any scan of these jobs records an outcome, because each one writes to its job. Covers every job rather than
// the newest updatedAt: Postgres stamps that when a transaction starts, so an outcome can commit after a newer-looking one.
// It also differs after an edit or a claim, which costs a page one extra refetch.
export const scanStatesDigest = (
  jobs: Pick<TPkiDiscoveryConfigs, "id" | "lastScanStatus" | "lastScanJobId" | "lastScanQueuedAt" | "updatedAt">[]
) =>
  crypto.nativeCrypto
    .createHash("sha256")
    .update(
      JSON.stringify(
        jobs
          .toSorted((left, right) => (left.id < right.id ? -1 : 1))
          .map((job) => [job.id, job.lastScanStatus, job.lastScanJobId, job.lastScanQueuedAt, job.updatedAt])
      )
    )
    .digest("hex");

const LOST_SCAN_MESSAGE = "The last scan stopped before it finished";

// How every response reports a scan that is saved as Pending or Running but isn't in flight any more.
const settleScan = <T>(scan: { status: string | null | undefined; message: T }, inFlight: boolean) =>
  IN_FLIGHT_SCAN_STATUSES.includes(scan.status ?? "") && !inFlight
    ? { status: PkiDiscoveryScanStatus.Failed, message: LOST_SCAN_MESSAGE }
    : scan;

export const settleJobScan = <T extends TScanState & Pick<TPkiDiscoveryConfigs, "lastScanMessage">>(
  job: T,
  inFlight: boolean
) => {
  const { status, message } = settleScan({ status: job.lastScanStatus, message: job.lastScanMessage }, inFlight);
  return { ...job, lastScanStatus: status, lastScanMessage: message };
};

// The run its job names has the job's age, so the two never disagree about whether the scan was lost, even when a scan
// that started with it saved its row later. Any other run a newer one replaced is lost whatever its age. Only read that
// way: if its worker is still alive, its real result replaces this.
export const settleScanRun = <
  T extends Pick<TPkiDiscoveryScanHistory, "id" | "status" | "startedAt" | "errorMessage"> & { hasNewerRun: boolean }
>(
  { hasNewerRun, ...run }: T,
  job: TScanState & Pick<TPkiDiscoveryConfigs, "lastScanJobId">
) => {
  const isJobsRun = job.lastScanStatus === PkiDiscoveryScanStatus.Running && job.lastScanJobId === run.id;
  const inFlight = isJobsRun ? isScanInFlight(job) : !hasNewerRun && run.startedAt > lostScanCutoff();
  const { status, message } = settleScan({ status: run.status, message: run.errorMessage }, inFlight);
  return { ...run, status: status ?? run.status, errorMessage: message };
};

export const MANUAL_SCAN_WAIT_HOURS = 24;

// The one owner of the wait between manual scans. lastFullScanAt comes from findScanTimes: a failed scan, or one that
// didn't read every region and connection completely, starts no wait and doesn't end one an earlier full scan started.
export const manualScanWait = (lastFullScanAt: Date | null) => {
  if (!lastFullScanAt) return null;
  const availableAt = new Date(lastFullScanAt.getTime() + MANUAL_SCAN_WAIT_HOURS * 60 * 60 * 1000);
  const availableInSeconds = Math.ceil((availableAt.getTime() - Date.now()) / 1000);
  return availableInSeconds > 0 ? { availableAt, availableInSeconds } : null;
};

// A run that began before this completed too long ago to make a manual scan wait, so findScanTimes needn't read it.
export const oldestRunStartingManualWait = () =>
  new Date(Date.now() - MANUAL_SCAN_WAIT_HOURS * 60 * 60 * 1000 - 2 * LONGEST_SCAN_MS);

// The run writing a scan's outcome. Before startScanRun saves it, a run is known by the claim it was queued with:
// null for a scheduled run, which holds none, and undefined for one queued by a release that didn't send its claim.
export type TScanRunRef = { scanHistoryId: string } | { claimedAt: Date | null | undefined };

// The caller makes the ID, so it can still find the run when this commits but its reply is lost.
export const startScanRun = async (
  discoveryId: string,
  scanHistoryId: string,
  startedAt: Date,
  deps: TScanRunDeps
): Promise<void> => {
  const run = {
    id: scanHistoryId,
    discoveryConfigId: discoveryId,
    startedAt,
    status: PkiDiscoveryScanStatus.Running,
    targetsScannedCount: 0,
    certificatesFoundCount: 0,
    installationsFoundCount: 0
  };
  await deps.pkiDiscoveryConfigDAL.transaction(async (tx) => {
    await deps.pkiDiscoveryScanHistoryDAL.create(run, tx);
    await deps.pkiDiscoveryConfigDAL.updateById(
      discoveryId,
      { lastScanStatus: PkiDiscoveryScanStatus.Running, lastScanJobId: scanHistoryId, lastScanQueuedAt: startedAt },
      tx
    );
  });
};

export const discardScanRunIfDeleted = async (
  discoveryId: string,
  scanHistoryId: string,
  deps: TScanRunDeps
): Promise<boolean> => {
  // A replica behind the primary would discard the run of a job just created, and leave the job Running.
  const discoveryConfig = await deps.pkiDiscoveryConfigDAL.findById(
    discoveryId,
    deps.pkiDiscoveryConfigDAL.primaryNode()
  );
  if (discoveryConfig) return false;
  logger.warn({ discoveryId }, "Discovery config was deleted during scan, aborting result processing");
  await deps.pkiDiscoveryScanHistoryDAL.deleteById(scanHistoryId);
  return true;
};

const recordOutcomeOnJob = async (
  discoveryId: string,
  run: TScanRunRef,
  outcome: Parameters<TPkiDiscoveryConfigDALFactory["recordScanOutcome"]>[2],
  deps: TScanRunDeps,
  tx: Knex
) => {
  const recorded = await deps.pkiDiscoveryConfigDAL.recordScanOutcome(discoveryId, run, outcome, tx);
  if (recorded) return;
  logger.warn(
    { discoveryId, ...run, status: outcome.lastScanStatus },
    `Discovery scan outcome not shown on its job: a newer scan was claimed or started, or the job was deleted [discoveryId=${discoveryId}] ${
      "scanHistoryId" in run ? `[scanHistoryId=${run.scanHistoryId}]` : `[claimedAt=${run.claimedAt?.toISOString()}]`
    } [status=${outcome.lastScanStatus}]`
  );
};

export const finishScanRun = async (
  {
    discoveryId,
    scanHistoryId,
    status,
    completedAt,
    targetsScannedCount,
    targetsFailedCount = 0,
    certificatesFoundCount,
    installationsFoundCount,
    installationsRemovedCount = 0,
    errorMessage,
    scannedTargets = null
  }: {
    discoveryId: string;
    scanHistoryId: string;
    status: PkiDiscoveryScanStatus;
    completedAt: Date;
    targetsScannedCount: number;
    targetsFailedCount?: number;
    certificatesFoundCount: number;
    installationsFoundCount: number;
    installationsRemovedCount?: number;
    errorMessage: string | null;
    scannedTargets?: TPkiDiscoveryScannedTarget[] | null;
  },
  deps: TScanRunDeps
) => {
  await deps.pkiDiscoveryConfigDAL.transaction(async (tx) => {
    await deps.pkiDiscoveryScanHistoryDAL.updateById(
      scanHistoryId,
      {
        status,
        completedAt,
        targetsScannedCount,
        targetsFailedCount,
        certificatesFoundCount,
        installationsFoundCount,
        installationsRemovedCount,
        errorMessage,
        // knex would send a bare array as a Postgres array, not JSON.
        scannedTargets: scannedTargets ? JSON.stringify(scannedTargets) : null
      },
      tx
    );
    await recordOutcomeOnJob(
      discoveryId,
      { scanHistoryId },
      {
        lastScanStatus: status,
        // Read only by the previous release, during a rolling deploy or after a rollback. This one takes the time from
        // the scan history (findScanTimes, findDueForScan).
        ...(status === PkiDiscoveryScanStatus.Completed && { lastScannedAt: completedAt }),
        lastScanMessage: truncateString(errorMessage, DB_VARCHAR_LIMIT)
      },
      deps,
      tx
    );
  });
};

// Ends a run that threw, whether or not it got as far as startScanRun. Retried, because the outage that broke the run often
// breaks this write too, and a job left Pending or Running refuses scans.
export const failScanRun = (
  discoveryId: string,
  { scanHistoryId, claimedAt }: { scanHistoryId: string; claimedAt: Date | null | undefined },
  message: string,
  deps: TScanRunDeps
) => {
  const errorMessage = truncateString(message, DB_VARCHAR_LIMIT);
  return retryWithBackoff(
    () =>
      deps.pkiDiscoveryConfigDAL.transaction(async (tx) => {
        // Waits for a startScanRun whose reply was lost but whose commit is still under way, so the read below sees it.
        await deps.pkiDiscoveryConfigDAL.findByIdForUpdate(discoveryId, tx);
        const started = await deps.pkiDiscoveryScanHistoryDAL.findById(scanHistoryId, tx);
        // finishScanRun, or an earlier attempt of this one, committed before its reply was lost.
        if (started && started.status !== PkiDiscoveryScanStatus.Running) return;
        if (started) {
          await deps.pkiDiscoveryScanHistoryDAL.updateById(
            scanHistoryId,
            { status: PkiDiscoveryScanStatus.Failed, completedAt: new Date(), errorMessage },
            tx
          );
        }
        await recordOutcomeOnJob(
          discoveryId,
          started ? { scanHistoryId } : { claimedAt },
          { lastScanStatus: PkiDiscoveryScanStatus.Failed, lastScanMessage: errorMessage },
          deps,
          tx
        );
      }),
    FAIL_SCAN_RETRIES,
    FAIL_SCAN_RETRY_BASE_MS
  );
};

export const sendScanCompletedTelemetry = async (
  telemetryService: Pick<TTelemetryServiceFactory, "sendPostHogEvents"> | undefined,
  {
    discoveryId,
    discoveryType,
    projectId,
    orgId,
    status,
    certificatesFound,
    installationsFound,
    durationMs
  }: {
    discoveryId: string;
    discoveryType: PkiDiscoveryType;
    projectId: string;
    orgId: string;
    status: PkiDiscoveryScanStatus;
    certificatesFound: number;
    installationsFound: number;
    durationMs: number;
  }
) => {
  if (!telemetryService) return;
  try {
    await telemetryService.sendPostHogEvents({
      event: PostHogEventTypes.PkiDiscoveryScanCompleted,
      distinctId: `platform/${projectId}`,
      organizationId: orgId,
      properties: { orgId, projectId, discoveryType, status, certificatesFound, installationsFound, durationMs }
    });
  } catch (telemetryError) {
    logger.error(telemetryError, `Failed to send PKI discovery scan telemetry [discoveryId=${discoveryId}]`);
  }
};
