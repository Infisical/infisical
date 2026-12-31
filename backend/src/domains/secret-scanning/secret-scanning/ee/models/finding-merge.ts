import { Finding, TFindingRecord } from "./finding";
import { TFindingLocationRow, TReopenedFinding, TScannedLocation } from "./scan-match";
import { SecretScanningFindingStatus } from "./secret-scanning-enums";

// How a scan's rows become findings and locations. A finding is one secret value in the project, and a location is one
// place it was found; findings from before that rule are merged into their value's finding as scans match them again.

export type TFindingState = Pick<TFindingRecord, "id" | "status">;

export type TMergeableFinding = Pick<
  TFindingRecord,
  | "id"
  | "resourceId"
  | "scanId"
  | "rule"
  | "status"
  | "triagedAt"
  | "triagedByUserId"
  | "triageComment"
  | "resolvedAt"
  | "lastDetectedAt"
  | "createdAt"
>;

// What the merged finding is saved with. Its triage and resolution come from the finding `verdictId` names, and its
// created and last detected times from the earliest and latest of `memberIds`.
export type TFindingMerge = {
  id: string;
  verdictId: string;
  status: SecretScanningFindingStatus;
  triageComment: string | null;
  memberIds: string[];
};

const MERGED_STATUS_PRECEDENCE: SecretScanningFindingStatus[] = [
  SecretScanningFindingStatus.Unresolved,
  SecretScanningFindingStatus.Resolved,
  SecretScanningFindingStatus.Ignore,
  SecretScanningFindingStatus.FalsePositive
];

const MERGED_STATUS_LABEL: Record<SecretScanningFindingStatus, string> = {
  [SecretScanningFindingStatus.Unresolved]: "unresolved",
  [SecretScanningFindingStatus.Resolved]: "resolved",
  [SecretScanningFindingStatus.Ignore]: "ignored",
  [SecretScanningFindingStatus.FalsePositive]: "false positive"
};

const triagedTimeOf = ({ triagedAt }: TMergeableFinding) => triagedAt?.getTime() ?? -Infinity;

// The merged finding takes the safest status, so a leak still open in one resource is never hidden by a verdict from
// another. Between equal statuses the latest triage wins, as the most recent decision about the value.
const isSaferFinding = (a: TMergeableFinding, b: TMergeableFinding) => {
  const rankA = MERGED_STATUS_PRECEDENCE.indexOf(a.status);
  const rankB = MERGED_STATUS_PRECEDENCE.indexOf(b.status);
  if (rankA !== rankB) return rankA < rankB;
  return triagedTimeOf(a) > triagedTimeOf(b);
};

// A row with no value groups only with its own place, so it's a finding of its own. A fingerprint contains colons and a
// blind index is hex, so the two keys can't collide.
export const valueKeyOf = ({
  secretFindingBlindIndex,
  fingerprint
}: Pick<TFindingLocationRow, "secretFindingBlindIndex" | "fingerprint">): string =>
  secretFindingBlindIndex ?? fingerprint;

// The rows at places the resource doesn't have yet, one per place.
export const selectNewLocationRows = <T>(
  rows: TFindingLocationRow[],
  findingIdByFingerprint: ReadonlyMap<string, T>
): TFindingLocationRow[] => {
  const newRowByFingerprint = new Map<string, TFindingLocationRow>();
  rows.forEach((row) => {
    if (!findingIdByFingerprint.has(row.fingerprint) && !newRowByFingerprint.has(row.fingerprint)) {
      newRowByFingerprint.set(row.fingerprint, row);
    }
  });
  return [...newRowByFingerprint.values()];
};

// A value's first new row gives a new finding its rule, severity and first location.
export const firstRowByValue = (newRows: TFindingLocationRow[]): Map<string, TFindingLocationRow> => {
  const rowByValue = new Map<string, TFindingLocationRow>();
  newRows.forEach((row) => {
    if (!rowByValue.has(valueKeyOf(row))) rowByValue.set(valueKeyOf(row), row);
  });
  return rowByValue;
};

// The value of each finding from before blind indexes existed, learned from the rows matching a place it holds.
// `unindexedFindingIds` are the located findings that have no blind index.
export const blindIndexByUnindexedFindingId = ({
  rows,
  findingIdByFingerprint,
  unindexedFindingIds
}: {
  rows: TFindingLocationRow[];
  findingIdByFingerprint: ReadonlyMap<string, string>;
  unindexedFindingIds: ReadonlySet<string>;
}): Map<string, string> => {
  const blindIndexByFindingId = new Map<string, string>();
  rows.forEach(({ fingerprint, secretFindingBlindIndex }) => {
    const findingId = findingIdByFingerprint.get(fingerprint);
    if (findingId && secretFindingBlindIndex && unindexedFindingIds.has(findingId)) {
      blindIndexByFindingId.set(findingId, secretFindingBlindIndex);
    }
  });
  return blindIndexByFindingId;
};

// A value can have several findings after a rollback, and the oldest takes the new locations. `findings` come oldest
// first (created time, then ID), ordered by the database because a JS Date drops the microseconds.
export const oldestFindingByBlindIndex = (
  findings: (TFindingState & { secretFindingBlindIndex: string })[]
): Map<string, TFindingState> => {
  const findingByBlindIndex = new Map<string, TFindingState>();
  findings.forEach(({ id, status, secretFindingBlindIndex }) => {
    if (!findingByBlindIndex.has(secretFindingBlindIndex)) {
      findingByBlindIndex.set(secretFindingBlindIndex, { id, status });
    }
  });
  return findingByBlindIndex;
};

export type TUnindexedFindingAssignment = {
  // The finding each value ends up with: its existing one, or its oldest unindexed one.
  findingByBlindIndex: Map<string, TFindingState>;
  // Unindexed findings that become their value's finding, so they are given its blind index.
  indexed: { id: string; blindIndex: string }[];
  // The findings merged away, by the finding that takes them in.
  losersByWinnerId: Map<string, TMergeableFinding[]>;
  mergedIntoById: Map<string, string>;
};

// `findingById` are the findings as locked. One missing from it was deleted since it was read, so its value is treated
// as having no finding.
export const assignUnindexedFindings = ({
  blindIndexByFindingId,
  findingByBlindIndex,
  findingById
}: {
  blindIndexByFindingId: ReadonlyMap<string, string>;
  findingByBlindIndex: ReadonlyMap<string, TFindingState>;
  findingById: ReadonlyMap<string, TMergeableFinding>;
}): TUnindexedFindingAssignment => {
  const assigned = new Map<string, TFindingState>();
  findingByBlindIndex.forEach(({ id }, blindIndex) => {
    const finding = findingById.get(id);
    if (finding) assigned.set(blindIndex, { id, status: finding.status });
  });

  const unindexedFindings = [...blindIndexByFindingId]
    .flatMap(([id, blindIndex]) => {
      const finding = findingById.get(id);
      return finding ? [{ finding, blindIndex }] : [];
    })
    .sort(
      (a, b) =>
        a.finding.createdAt.getTime() - b.finding.createdAt.getTime() || a.finding.id.localeCompare(b.finding.id)
    );

  const indexed: { id: string; blindIndex: string }[] = [];
  const losersByWinnerId = new Map<string, TMergeableFinding[]>();
  const mergedIntoById = new Map<string, string>();

  unindexedFindings.forEach(({ finding, blindIndex }) => {
    const winner = assigned.get(blindIndex);
    if (winner) {
      mergedIntoById.set(finding.id, winner.id);
      losersByWinnerId.set(winner.id, [...(losersByWinnerId.get(winner.id) ?? []), finding]);
    } else {
      indexed.push({ id: finding.id, blindIndex });
      assigned.set(blindIndex, { id: finding.id, status: finding.status });
    }
  });

  return { findingByBlindIndex: assigned, indexed, losersByWinnerId, mergedIntoById };
};

const toMergeNote = (
  { resourceId, status, triagedAt, triageComment }: TMergeableFinding,
  resourceNameById: ReadonlyMap<string, string>
) =>
  `Merged from ${resourceNameById.get(resourceId)}: ${MERGED_STATUS_LABEL[status]}${
    triagedAt ? ` on ${triagedAt.toISOString().slice(0, 10)}` : ""
  }${triageComment ? `: ${triageComment}` : ""}`;

// `hasEarlierLocations`: the winner holds locations earlier scans saved, which means it already took in another finding.
export const mergeFindings = ({
  winner,
  losers,
  scanId,
  hasEarlierLocations,
  resourceNameById
}: {
  winner: TMergeableFinding;
  losers: TMergeableFinding[];
  scanId: string;
  hasEarlierLocations: boolean;
  resourceNameById: ReadonlyMap<string, string>;
}): { merge: TFindingMerge; reopened?: TReopenedFinding } => {
  // A finding this scan created and nobody triaged is only the value's newer places, so the merge gives what saving
  // them on the older finding would have: its verdict stands, and a resolved one is reopened by them. Once it has
  // taken in an older finding it carries that one's verdict, so it counts like any other finding.
  const isFromThisScan = winner.scanId === scanId && !winner.triagedAt && !hasEarlierLocations;
  const candidates = isFromThisScan ? losers : [winner, ...losers];
  const verdict = candidates.reduce((best, finding) => (isSaferFinding(finding, best) ? finding : best));
  const reopening = Finding.reopenByScan();
  const isReopened = isFromThisScan && reopening.fromStatuses.includes(verdict.status);
  // Triage saved before triagedAt existed has none, so a comment or a verdict other than the merged one counts too.
  const notes = candidates
    .filter(
      (finding) =>
        finding !== verdict && Boolean(finding.triagedAt || finding.triageComment || finding.status !== verdict.status)
    )
    .sort((a, b) => triagedTimeOf(a) - triagedTimeOf(b))
    .map((finding) => toMergeNote(finding, resourceNameById));

  return {
    merge: {
      id: winner.id,
      verdictId: verdict.id,
      status: isReopened ? reopening.set.status : verdict.status,
      triageComment: [verdict.triageComment, notes.join("\n")].filter(Boolean).join("\n\n") || null,
      memberIds: [winner.id, ...losers.map(({ id }) => id)]
    },
    reopened: isReopened ? { id: winner.id, rule: winner.rule } : undefined
  };
};

// Every row's finding, including rows at places an earlier scan saved, whose finding `findingIdByFingerprint` gives.
export const toScannedLocations = ({
  rows,
  findingIdByFingerprint,
  mergedIntoById,
  findingById,
  findingByValue,
  reopenedFindings
}: {
  rows: TFindingLocationRow[];
  findingIdByFingerprint: ReadonlyMap<string, string>;
  mergedIntoById: ReadonlyMap<string, string>;
  findingById: ReadonlyMap<string, TFindingState>;
  findingByValue: ReadonlyMap<string, TFindingState>;
  reopenedFindings: TReopenedFinding[];
}): TScannedLocation[] => {
  const reopenedIds = new Set(reopenedFindings.map(({ id }) => id));

  return rows.map(({ fingerprint, rule, details, secretFindingBlindIndex }) => {
    const locatedFindingId = findingIdByFingerprint.get(fingerprint);
    const existingFindingId = locatedFindingId && (mergedIntoById.get(locatedFindingId) ?? locatedFindingId);
    const finding = existingFindingId
      ? findingById.get(existingFindingId)!
      : findingByValue.get(valueKeyOf({ secretFindingBlindIndex, fingerprint }))!;
    const status = reopenedIds.has(finding.id) ? Finding.reopenByScan().set.status : finding.status;

    return { id: finding.id, status, fingerprint, rule, details, isNew: !existingFindingId };
  });
};
