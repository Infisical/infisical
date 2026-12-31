import { randomUUID } from "node:crypto";

import { EntityNotFoundError } from "@app/domains/lib/errors";

import { isPullRequestCheckSkipStatus, TPullRequestCheckSkipStatus } from "./providers/github/pull-request-check";
import {
  SecretScanningFindingConfidence,
  SecretScanningFindingSeverity,
  SecretScanningFindingStatus
} from "./secret-scanning-enums";

export type TFindingRecord = {
  id: string;
  // The finding's first location is kept on it too, for clients and pods from before locations existed.
  resourceId: string;
  scanId: string;
  fingerprint: string;
  details: unknown;
  createdByScanId: string | null;
  rule: string;
  severity: SecretScanningFindingSeverity;
  confidence: SecretScanningFindingConfidence | null;
  // Null when the rule matched only a file's path, or for a finding saved before blind indexes existed.
  secretFindingBlindIndex: string | null;
  status: SecretScanningFindingStatus;
  triageComment: string | null;
  triagedByUserId: string | null;
  triagedAt: Date | null;
  resolvedAt: Date | null;
  lastDetectedAt: Date;
  createdAt: Date;
  updatedAt: Date;
};

export type TNewFindingInput = Pick<
  TFindingRecord,
  "resourceId" | "scanId" | "fingerprint" | "details" | "rule" | "severity" | "secretFindingBlindIndex"
>;

// Undefined means unchanged.
export type TFindingTriageChanges = Partial<
  Pick<TFindingRecord, "status" | "triageComment" | "triagedAt" | "triagedByUserId" | "resolvedAt">
>;

// One secret value in a project, wherever its resources hold it.
export class Finding {
  // The order a list sorted by status shows them in.
  static readonly STATUS_DISPLAY_ORDER: readonly SecretScanningFindingStatus[] = [
    SecretScanningFindingStatus.Unresolved,
    SecretScanningFindingStatus.Resolved,
    SecretScanningFindingStatus.FalsePositive,
    SecretScanningFindingStatus.Ignore
  ];

  private constructor(
    readonly id: string,
    readonly resourceId: string,
    readonly scanId: string,
    readonly fingerprint: string,
    readonly details: unknown,
    private readonly createdByScanId: string | null,
    readonly rule: string,
    readonly severity: SecretScanningFindingSeverity,
    readonly confidence: SecretScanningFindingConfidence | null,
    readonly secretFindingBlindIndex: string | null,
    readonly status: SecretScanningFindingStatus,
    readonly triageComment: string | null,
    readonly triagedByUserId: string | null,
    readonly triagedAt: Date | null,
    readonly resolvedAt: Date | null,
    readonly lastDetectedAt: Date,
    readonly createdAt: Date,
    readonly updatedAt: Date
  ) {}

  static create(input: TNewFindingInput, now: Date = new Date()): Finding {
    return Finding.restore({
      ...input,
      id: randomUUID(),
      createdByScanId: input.scanId,
      confidence: null,
      status: SecretScanningFindingStatus.Unresolved,
      triageComment: null,
      triagedByUserId: null,
      triagedAt: null,
      resolvedAt: null,
      lastDetectedAt: now,
      createdAt: now,
      updatedAt: now
    });
  }

  static restore(record: TFindingRecord): Finding {
    return new Finding(
      record.id,
      record.resourceId,
      record.scanId,
      record.fingerprint,
      record.details,
      record.createdByScanId,
      record.rule,
      record.severity,
      record.confidence,
      record.secretFindingBlindIndex,
      record.status,
      record.triageComment,
      record.triagedByUserId,
      record.triagedAt,
      record.resolvedAt,
      record.lastDetectedAt,
      record.createdAt,
      record.updatedAt
    );
  }

  static notFound(findingId: string): EntityNotFoundError {
    return new EntityNotFoundError({ message: `Could not find Secret Scanning Finding with ID "${findingId}"` });
  }

  // What a scan does to a finding whose value turned up somewhere new: only a resolved one is a regression. Applied to
  // every finding of the scan in one UPDATE.
  static reopenByScan(): {
    fromStatuses: readonly SecretScanningFindingStatus[];
    set: Required<Pick<TFindingTriageChanges, "status" | "resolvedAt">>;
  } {
    return {
      fromStatuses: [SecretScanningFindingStatus.Resolved],
      set: { status: SecretScanningFindingStatus.Unresolved, resolvedAt: null }
    };
  }

  // Only an open finding being closed out counts; reopening one, or moving it between closed statuses, does not.
  static isClosedBy({
    previousStatus,
    status
  }: {
    previousStatus?: SecretScanningFindingStatus;
    status: SecretScanningFindingStatus;
  }): boolean {
    return (
      previousStatus === SecretScanningFindingStatus.Unresolved && status !== SecretScanningFindingStatus.Unresolved
    );
  }

  // `userId` is null when a machine identity triages. `previousStatus` is undefined when the status stays the same.
  triage(
    {
      status,
      triageComment,
      userId
    }: { status?: SecretScanningFindingStatus; triageComment?: string | null; userId: string | null },
    now: Date = new Date()
  ): { changes: TFindingTriageChanges; previousStatus?: SecretScanningFindingStatus } {
    const isStatusChange = status !== undefined && status !== this.status;

    return {
      changes: {
        status,
        triageComment,
        ...((isStatusChange || triageComment !== undefined) && { triagedAt: now, triagedByUserId: userId }),
        ...(isStatusChange && { resolvedAt: status === SecretScanningFindingStatus.Resolved ? now : null })
      },
      previousStatus: isStatusChange ? this.status : undefined
    };
  }

  // From the button on a pull request's check, so there is no Infisical user to record. Null when the finding is already
  // a false positive or ignored, which that button leaves as it is.
  skipFromPullRequest(
    { status, triageComment }: { status: TPullRequestCheckSkipStatus; triageComment: string },
    now: Date = new Date()
  ): Required<TFindingTriageChanges> | null {
    if (isPullRequestCheckSkipStatus(this.status)) return null;
    return { status, triageComment, triagedAt: now, triagedByUserId: null, resolvedAt: null };
  }

  toJSON(): TFindingRecord {
    return {
      id: this.id,
      resourceId: this.resourceId,
      scanId: this.scanId,
      fingerprint: this.fingerprint,
      details: this.details,
      createdByScanId: this.createdByScanId,
      rule: this.rule,
      severity: this.severity,
      confidence: this.confidence,
      secretFindingBlindIndex: this.secretFindingBlindIndex,
      status: this.status,
      triageComment: this.triageComment,
      triagedByUserId: this.triagedByUserId,
      triagedAt: this.triagedAt,
      resolvedAt: this.resolvedAt,
      lastDetectedAt: this.lastDetectedAt,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt
    };
  }
}
