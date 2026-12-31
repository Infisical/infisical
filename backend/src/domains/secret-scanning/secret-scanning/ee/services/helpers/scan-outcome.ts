import type { TScanFailure } from "../../models/scan";
import type { TFindingLocationRow, TReopenedFinding, TScannedLocation } from "../../models/scan-match";
import type { TCoveredCommits } from "../../models/secret-scanning-types";
import type { TScanCounts } from "../dependencies";

export type TScanDataSource = { id: string; projectId: string };

export type TCompleteRealtimeScanInput = {
  dataSource: TScanDataSource;
  resourceId: string;
  scanId: string;
  rows: TFindingLocationRow[];
  // The locations the earlier scan matched in these commits count as matched by this one. Other locations saved there,
  // such as of a value since allowlisted, don't.
  covered?: TCoveredCommits;
  // Saved on the completed scan.
  getMetadata?: (scannedLocations: TScannedLocation[]) => unknown;
};

/**
 * Closing a scan. Each outcome is one transaction that moves the scan to its final status and emits its alert, so an
 * alert goes out exactly when its scan closes. A scan something else already closed (the stuck scan reaper, another
 * attempt) keeps that outcome and emits nothing.
 *
 * The alert's org is read before the transaction. A project being deleted is hidden before its scans are removed, so its
 * scans still close, with no alert.
 */
export type TScanOutcome = {
  // Null when the scan was already closed. The counts are read back, since a resumed scan never saw the batches an
  // earlier attempt saved.
  completeFullScan(input: { dataSource: TScanDataSource; scanId: string }): Promise<TScanCounts | null>;
  // Saves the findings in the transaction that closes the scan. They are saved even when it was already closed, since
  // they are real; the counts are null then.
  completeRealtimeScan(input: TCompleteRealtimeScanInput): Promise<{
    scannedLocations: TScannedLocation[];
    reopenedFindings: TReopenedFinding[];
    counts: TScanCounts | null;
  }>;
  // False when the scan was already closed. Only a failure with an `alertDataSource` alerts: leave it out when the scan
  // never really ran for the customer (a duplicate of a scan in progress, a job that couldn't be queued or prepared).
  failScan(input: TScanFailure & { scanId: string; alertDataSource?: TScanDataSource }): Promise<boolean>;
};
