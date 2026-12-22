import { Knex } from "knex";
import { z } from "zod";

import { TPkiDiscoveryConfigs } from "@app/db/schemas";
import { logger } from "@app/lib/logger";
import { TTelemetryServiceFactory } from "@app/services/telemetry/telemetry-service";
import { PostHogEventTypes } from "@app/services/telemetry/telemetry-types";

import { TPkiDiscoveryConfigDALFactory } from "./pki-discovery-config-dal";
import { TPkiDiscoveryScanHistoryDALFactory } from "./pki-discovery-scan-history-dal";
import {
  PkiDiscoveryScanStatus,
  PkiDiscoveryType,
} from "./pki-discovery-types";

export const DB_SHORT_VARCHAR_LIMIT = 255;
export const DB_VARCHAR_LIMIT = 4096;

export enum PkiDiscoveryScannedTargetStatus {
  Complete = "complete",
  Partial = "partial",
  Failed = "failed",
  Ignored = "ignored",
}

// Only AWS Certificate Manager scans record scanned targets: one per connection and region.
export const PkiDiscoveryScannedTargetSchema = z.object({
  connectionName: z
    .string()
    .describe("The name of the connection that covered this target."),
  accountId: z
    .string()
    .nullable()
    .describe(
      "The AWS account the connection reached, or null when the connection failed before its account was known.",
    ),
  region: z.string().describe("The AWS region of this target."),
  status: z
    .nativeEnum(PkiDiscoveryScannedTargetStatus)
    .describe(
      "complete when the whole region was read and saved, partial when only part of it was read, failed when it could not be read, and ignored when it was read but the job changed during the scan, so its results were not saved.",
    ),
  readBy: z
    .string()
    .nullable()
    .optional()
    .describe(
      "The connection that read this account and region in the same scan, when this connection reused its read instead of reading the region itself.",
    ),
});

export type TPkiDiscoveryScannedTarget = z.infer<
  typeof PkiDiscoveryScannedTargetSchema
>;

export const MAX_SCANNED_TARGETS_IN_RESPONSE = 50;

const SCANNED_TARGET_STATUS_ORDER: Record<
  PkiDiscoveryScannedTargetStatus,
  number
> = {
  [PkiDiscoveryScannedTargetStatus.Failed]: 0,
  [PkiDiscoveryScannedTargetStatus.Partial]: 1,
  [PkiDiscoveryScannedTargetStatus.Ignored]: 2,
  [PkiDiscoveryScannedTargetStatus.Complete]: 3,
};

// A job can cover 100 connections in every region, and the scan list is polled while a scan runs, so a response
// carries only the targets worth showing (failed and partial first) and the total for the rest.
export const summarizeScannedTargets = <
  T extends { scannedTargets?: TPkiDiscoveryScannedTarget[] | null },
>(
  scan: T,
): T & { scannedTargetsCount: number | null } => {
  const targets = scan.scannedTargets;
  if (!targets)
    return { ...scan, scannedTargets: null, scannedTargetsCount: null };
  const shown = targets
    .map((target, index) => ({ target, index }))
    .sort(
      (a, b) =>
        SCANNED_TARGET_STATUS_ORDER[a.target.status] -
          SCANNED_TARGET_STATUS_ORDER[b.target.status] || a.index - b.index,
    )
    .slice(0, MAX_SCANNED_TARGETS_IN_RESPONSE)
    .map(({ target }) => target);
  return {
    ...scan,
    scannedTargets: shown,
    scannedTargetsCount: targets.length,
  };
};

export const truncateString = (
  value: string | null | undefined,
  maxLength: number,
): string | null => {
  if (value === null || value === undefined) {
    return null;
  }
  if (value.length <= maxLength) {
    return value;
  }
  const truncationSuffix = "... (truncated)";
  return (
    value.substring(0, maxLength - truncationSuffix.length) + truncationSuffix
  );
};

type TScanRunDeps = {
  pkiDiscoveryConfigDAL: Pick<
    TPkiDiscoveryConfigDALFactory,
    | "transaction"
    | "updateById"
    | "recordScanOutcome"
    | "findById"
    | "primaryNode"
  >;
  pkiDiscoveryScanHistoryDAL: Pick<
    TPkiDiscoveryScanHistoryDALFactory,
    "create" | "updateById" | "deleteById"
  >;
};

export const IN_FLIGHT_SCAN_STATUSES: string[] = [
  PkiDiscoveryScanStatus.Pending,
  PkiDiscoveryScanStatus.Running,
];

// The largest job of any type is an ACM one: 100 connections in 29 regions, 24 regions at once, each reading 5,000
// certificates at ACM's 10 requests a second, takes about 18 hours. Under a day, so the daily pass picks up a scan the
// pass before it started and lost.
const LONGEST_SCAN_MS = 20 * 60 * 60 * 1000;

// A Pending or Running scan queued at or before this is lost: its worker died before writing a result. If it is alive after
// all, two can run: an installation keeps what the later one wrote, and is never removed for the earlier one, and the
// job shows only the later one's outcome (recordScanOutcome).
export const lostScanCutoff = () => new Date(Date.now() - LONGEST_SCAN_MS);

export type TScanState = Pick<
  TPkiDiscoveryConfigs,
  "lastScanStatus" | "lastScanQueuedAt" | "updatedAt"
>;

// updatedAt only stands in for a scan started by a release without lastScanQueuedAt: every write to the job moves it, even
// a gateway's deletion. The DAL's SCAN_QUEUED_AT is the same rule in SQL.
export const scanQueuedAt = ({
  lastScanQueuedAt,
  updatedAt,
}: Omit<TScanState, "lastScanStatus">) => lastScanQueuedAt ?? updatedAt;

export const isScanInFlight = (job: TScanState) =>
  IN_FLIGHT_SCAN_STATUSES.includes(job.lastScanStatus ?? "") &&
  scanQueuedAt(job) > lostScanCutoff();

// The run writing a scan's outcome. Before startScanRun gives it an ID, a run is known by the claim it was queued with:
// null for a scheduled run, which holds none, and undefined for one queued by a release that didn't send its claim.
export type TScanRunRef =
  | { scanHistoryId: string }
  | { claimedAt: Date | null | undefined };

export const startScanRun = async (
  discoveryId: string,
  startedAt: Date,
  deps: TScanRunDeps,
): Promise<string> => {
  const history = await deps.pkiDiscoveryConfigDAL.transaction(async (tx) => {
    const created = await deps.pkiDiscoveryScanHistoryDAL.create(
      {
        discoveryConfigId: discoveryId,
        startedAt,
        status: PkiDiscoveryScanStatus.Running,
        targetsScannedCount: 0,
        certificatesFoundCount: 0,
        installationsFoundCount: 0,
      },
      tx,
    );
    await deps.pkiDiscoveryConfigDAL.updateById(
      discoveryId,
      {
        lastScanStatus: PkiDiscoveryScanStatus.Running,
        lastScanJobId: created.id,
        lastScanQueuedAt: startedAt,
      },
      tx,
    );
    return created;
  });
  return history.id;
};

export const discardScanRunIfDeleted = async (
  discoveryId: string,
  scanHistoryId: string,
  deps: TScanRunDeps,
): Promise<boolean> => {
  // A replica behind the primary would discard the run of a job just created, and leave the job Running.
  const discoveryConfig = await deps.pkiDiscoveryConfigDAL.findById(
    discoveryId,
    deps.pkiDiscoveryConfigDAL.primaryNode(),
  );
  if (discoveryConfig) return false;
  logger.warn(
    { discoveryId },
    "Discovery config was deleted during scan, aborting result processing",
  );
  await deps.pkiDiscoveryScanHistoryDAL.deleteById(scanHistoryId);
  return true;
};

const recordOutcomeOnJob = async (
  discoveryId: string,
  run: TScanRunRef,
  outcome: Parameters<TPkiDiscoveryConfigDALFactory["recordScanOutcome"]>[2],
  deps: TScanRunDeps,
  tx: Knex,
) => {
  const recorded = await deps.pkiDiscoveryConfigDAL.recordScanOutcome(
    discoveryId,
    run,
    outcome,
    tx,
  );
  if (recorded) return;
  logger.warn(
    { discoveryId, ...run, status: outcome.lastScanStatus },
    `Discovery scan outcome not shown on its job: a newer scan was claimed or started, or the job was deleted [discoveryId=${discoveryId}] ${
      "scanHistoryId" in run
        ? `[scanHistoryId=${run.scanHistoryId}]`
        : `[claimedAt=${run.claimedAt?.toISOString()}]`
    } [status=${outcome.lastScanStatus}]`,
  );
};

export const finishScanRun = async (
  {
    discoveryId,
    scanHistoryId,
    status,
    completedAt,
    targetsScannedCount,
    certificatesFoundCount,
    installationsFoundCount,
    installationsRemovedCount = 0,
    errorMessage,
    scannedTargets = null,
  }: {
    discoveryId: string;
    scanHistoryId: string;
    status: PkiDiscoveryScanStatus;
    completedAt: Date;
    targetsScannedCount: number;
    certificatesFoundCount: number;
    installationsFoundCount: number;
    installationsRemovedCount?: number;
    errorMessage: string | null;
    scannedTargets?: TPkiDiscoveryScannedTarget[] | null;
  },
  deps: TScanRunDeps,
) => {
  await deps.pkiDiscoveryConfigDAL.transaction(async (tx) => {
    await deps.pkiDiscoveryScanHistoryDAL.updateById(
      scanHistoryId,
      {
        status,
        completedAt,
        targetsScannedCount,
        certificatesFoundCount,
        installationsFoundCount,
        installationsRemovedCount,
        errorMessage,
        // knex would send a bare array as a Postgres array, not JSON.
        scannedTargets: scannedTargets ? JSON.stringify(scannedTargets) : null,
      },
      tx,
    );
    await recordOutcomeOnJob(
      discoveryId,
      { scanHistoryId },
      {
        lastScanStatus: status,
        // Only a completed scan starts the manual scan cooldown and the scheduler's interval, so a failed job is
        // retried on the next scheduled pass and can be rerun by hand at once.
        ...(status === PkiDiscoveryScanStatus.Completed && {
          lastScannedAt: completedAt,
        }),
        lastScanMessage: truncateString(errorMessage, DB_VARCHAR_LIMIT),
      },
      deps,
      tx,
    );
  });
};

export const failScanRun = async (
  discoveryId: string,
  run: TScanRunRef,
  error: unknown,
  deps: TScanRunDeps,
) => {
  const message = truncateString(
    error instanceof Error ? error.message : "Unknown error",
    DB_VARCHAR_LIMIT,
  );
  await deps.pkiDiscoveryConfigDAL.transaction(async (tx) => {
    if ("scanHistoryId" in run) {
      await deps.pkiDiscoveryScanHistoryDAL.updateById(
        run.scanHistoryId,
        {
          status: PkiDiscoveryScanStatus.Failed,
          completedAt: new Date(),
          errorMessage: message,
        },
        tx,
      );
    }
    await recordOutcomeOnJob(
      discoveryId,
      run,
      {
        lastScanStatus: PkiDiscoveryScanStatus.Failed,
        lastScanMessage: message,
      },
      deps,
      tx,
    );
  });
};

export const sendScanCompletedTelemetry = async (
  telemetryService:
    | Pick<TTelemetryServiceFactory, "sendPostHogEvents">
    | undefined,
  {
    discoveryId,
    discoveryType,
    projectId,
    orgId,
    status,
    certificatesFound,
    installationsFound,
    durationMs,
  }: {
    discoveryId: string;
    discoveryType: PkiDiscoveryType;
    projectId: string;
    orgId: string;
    status: PkiDiscoveryScanStatus;
    certificatesFound: number;
    installationsFound: number;
    durationMs: number;
  },
) => {
  if (!telemetryService) return;
  try {
    await telemetryService.sendPostHogEvents({
      event: PostHogEventTypes.PkiDiscoveryScanCompleted,
      distinctId: `platform/${projectId}`,
      organizationId: orgId,
      properties: {
        orgId,
        projectId,
        discoveryType,
        status,
        certificatesFound,
        installationsFound,
        durationMs,
      },
    });
  } catch (telemetryError) {
    logger.error(
      telemetryError,
      `Failed to send PKI discovery scan telemetry [discoveryId=${discoveryId}]`,
    );
  }
};
