import { randomUUID } from "node:crypto";

import { NEVER_STARTED_SCAN_STATUS_MESSAGE, STUCK_SCAN_STATUS_MESSAGE } from "./scan-status-messages";
import { SecretScanningScanStatus, SecretScanningScanTrigger, SecretScanningScanType } from "./secret-scanning-enums";

export type TScanRecord = {
  id: string;
  status: SecretScanningScanStatus;
  statusMessage: string | null;
  type: SecretScanningScanType;
  resourceId: string;
  createdAt: Date;
  startedAt: Date | null;
  lastScannedCommit: string | null;
  progressUpdatedAt: Date | null;
  lastScannedCommitDigest: string | null;
  triggeredByUserId: string | null;
  completedAt: Date | null;
  // Null for scans saved before triggers were recorded.
  trigger: SecretScanningScanTrigger | null;
  metadata: unknown;
};

export type TScanResumePoint = { lastScannedCommit: string; lastScannedCommitDigest: string };

// A scan's move to another status, applied in one UPDATE guarded on `fromStatuses`. A scan something else already closed
// keeps its outcome. Only the columns in `set` change.
export type TScanTransition = {
  fromStatuses: readonly SecretScanningScanStatus[];
  set: Partial<
    Pick<
      TScanRecord,
      | "status"
      | "statusMessage"
      | "startedAt"
      | "completedAt"
      | "progressUpdatedAt"
      | "lastScannedCommit"
      | "lastScannedCommitDigest"
      | "metadata"
    >
  >;
};

export type TScanSummary = {
  lastScannedAt: Date | null;
  lastScanStatus: SecretScanningScanStatus | null;
  lastScanStatusMessage: string | null;
};

export type TScanFailure = { statusMessage: string; fromStatuses?: readonly SecretScanningScanStatus[] };

// One read of a resource: its whole history, or the commits of one push or pull request.
export class Scan {
  static readonly IN_FLIGHT_STATUSES: readonly SecretScanningScanStatus[] = [
    SecretScanningScanStatus.Queued,
    SecretScanningScanStatus.Scanning
  ];

  private constructor(
    readonly id: string,
    readonly status: SecretScanningScanStatus,
    readonly statusMessage: string | null,
    readonly type: SecretScanningScanType,
    readonly resourceId: string,
    readonly createdAt: Date,
    readonly startedAt: Date | null,
    private readonly lastScannedCommit: string | null,
    private readonly progressUpdatedAt: Date | null,
    private readonly lastScannedCommitDigest: string | null,
    readonly triggeredByUserId: string | null,
    readonly completedAt: Date | null,
    readonly trigger: SecretScanningScanTrigger | null,
    readonly metadata: unknown
  ) {}

  static createFull(
    input: { resourceId: string; trigger: SecretScanningScanTrigger; triggeredByUserId?: string | null },
    now: Date = new Date()
  ): Scan {
    return Scan.create({ ...input, id: randomUUID(), type: SecretScanningScanType.Historical }, now);
  }

  static createForPush(input: { resourceId: string }, now: Date = new Date()): Scan {
    return Scan.create(
      {
        ...input,
        id: randomUUID(),
        type: SecretScanningScanType.Realtime,
        trigger: SecretScanningScanTrigger.Push
      },
      now
    );
  }

  // For a scan reported back to where it was requested: the report is created first and already carries the scan's ID.
  static createReported(
    input: { id: string; resourceId: string; trigger: SecretScanningScanTrigger; metadata: unknown },
    now: Date = new Date()
  ): Scan {
    return Scan.create({ ...input, type: SecretScanningScanType.Realtime }, now);
  }

  static restore(record: TScanRecord): Scan {
    return new Scan(
      record.id,
      record.status,
      record.statusMessage,
      record.type,
      record.resourceId,
      record.createdAt,
      record.startedAt,
      record.lastScannedCommit,
      record.progressUpdatedAt,
      record.lastScannedCommitDigest,
      record.triggeredByUserId,
      record.completedAt,
      record.trigger,
      record.metadata
    );
  }

  // Also from `scanning`, which a retry finds, but never from a closed status: when only a side effect after the scan
  // threw, the queue hands the whole job back, and a completed scan must not start again.
  static start({ trackProgress }: { trackProgress: boolean }, now: Date = new Date()): TScanTransition {
    return {
      fromStatuses: Scan.IN_FLIGHT_STATUSES,
      set: {
        status: SecretScanningScanStatus.Scanning,
        startedAt: now,
        ...(trackProgress && { progressUpdatedAt: now })
      }
    };
  }

  static recordProgress(resumePoint?: TScanResumePoint, now: Date = new Date()): TScanTransition {
    return {
      fromStatuses: [SecretScanningScanStatus.Scanning],
      set: { ...resumePoint, progressUpdatedAt: now }
    };
  }

  // Undefined metadata leaves what the scan was created with.
  static complete({ metadata }: { metadata?: unknown } = {}, now: Date = new Date()): TScanTransition {
    return {
      fromStatuses: [SecretScanningScanStatus.Scanning],
      set: {
        status: SecretScanningScanStatus.Completed,
        statusMessage: null,
        completedAt: now,
        ...(metadata !== undefined && { metadata })
      }
    };
  }

  // `queued` is accepted alongside `scanning` by default because a failure before the status was set leaves the scan
  // `queued`.
  static fail(
    { statusMessage, fromStatuses = Scan.IN_FLIGHT_STATUSES }: TScanFailure,
    now: Date = new Date()
  ): TScanTransition {
    return {
      fromStatuses,
      set: { status: SecretScanningScanStatus.Failed, statusMessage, completedAt: now }
    };
  }

  // The status is the newest scan's. A queued scan has no start time yet, so the last scan time comes from the latest scan
  // that actually started. Of scans created at the same time, the first given counts as the newest.
  static summarize(scans: Pick<TScanRecord, "status" | "statusMessage" | "createdAt" | "startedAt">[]): TScanSummary {
    const lastScan = scans.length
      ? scans.reduce((latest, scan) => (scan.createdAt > latest.createdAt ? scan : latest))
      : null;
    const lastScannedAt = scans.reduce<Date | null>(
      (latest, { startedAt }) => (startedAt && (!latest || startedAt > latest) ? startedAt : latest),
      null
    );
    return {
      lastScannedAt,
      lastScanStatus: lastScan?.status ?? null,
      lastScanStatusMessage: lastScan?.statusMessage ?? null
    };
  }

  // One full scan of a resource at a time, so a resource with one in flight isn't queued again.
  static selectResourcesToScan<T extends { id: string }>(resources: T[], inFlightFullScans: Scan[]): T[] {
    const scannedResourceIds = new Set(inFlightFullScans.map(({ resourceId }) => resourceId));
    return resources.filter(({ id }) => !scannedResourceIds.has(id));
  }

  // How many findings a completed scan alerts on; none means no alert.
  // - A secret the scan found first is news. A new place of one that's still unresolved was already alerted on, and one
  //   of a false positive or an ignored finding needs no action.
  // - A full scan never alerts on a finding it reopened: a secret coming back is news when someone pushes it, not when
  //   history is read again.
  static countFindingsToAlertOn({
    type,
    newUnresolvedFindings,
    reopenedFindings
  }: {
    type: SecretScanningScanType;
    newUnresolvedFindings: number;
    reopenedFindings: number;
  }): number {
    return type === SecretScanningScanType.Historical
      ? newUnresolvedFindings
      : newUnresolvedFindings + reopenedFindings;
  }

  // A scan queued from the data source's resources covers what listing the provider covered, so it applies the list's
  // filters. A resource a push added gets its first scan without them: a GitLab group webhook also delivers subgroup
  // projects, which the list leaves out.
  get appliesListFilters(): boolean {
    return (
      this.trigger === SecretScanningScanTrigger.Manual || this.trigger === SecretScanningScanTrigger.ResourcesAdded
    );
  }

  get resumePoint(): TScanResumePoint | null {
    if (!this.lastScannedCommit) return null;
    return { lastScannedCommit: this.lastScannedCommit, lastScannedCommitDigest: this.lastScannedCommitDigest ?? "" };
  }

  // How a scan nothing works on any more fails. Only from the status read: if the worker finishes between the read and the
  // write, the scan keeps its real outcome.
  giveUp(): TScanFailure {
    // A queued scan here is a realtime scan whose job was lost before it started; its payload isn't stored, so it can't
    // be redelivered the way a queued full scan is.
    const statusMessage =
      this.status === SecretScanningScanStatus.Queued ? NEVER_STARTED_SCAN_STATUS_MESSAGE : STUCK_SCAN_STATUS_MESSAGE;

    return { statusMessage, fromStatuses: [this.status] };
  }

  toJSON(): TScanRecord {
    return {
      id: this.id,
      status: this.status,
      statusMessage: this.statusMessage,
      type: this.type,
      resourceId: this.resourceId,
      createdAt: this.createdAt,
      startedAt: this.startedAt,
      lastScannedCommit: this.lastScannedCommit,
      progressUpdatedAt: this.progressUpdatedAt,
      lastScannedCommitDigest: this.lastScannedCommitDigest,
      triggeredByUserId: this.triggeredByUserId,
      completedAt: this.completedAt,
      trigger: this.trigger,
      metadata: this.metadata
    };
  }

  private static create(
    input: {
      id: string;
      resourceId: string;
      type: SecretScanningScanType;
      trigger: SecretScanningScanTrigger;
      triggeredByUserId?: string | null;
      metadata?: unknown;
    },
    now: Date
  ): Scan {
    return Scan.restore({
      id: input.id,
      status: SecretScanningScanStatus.Queued,
      statusMessage: null,
      type: input.type,
      resourceId: input.resourceId,
      createdAt: now,
      startedAt: null,
      lastScannedCommit: null,
      progressUpdatedAt: null,
      lastScannedCommitDigest: null,
      triggeredByUserId: input.triggeredByUserId ?? null,
      completedAt: null,
      trigger: input.trigger,
      metadata: input.metadata ?? null
    });
  }
}
