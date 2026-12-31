import { titleCaseToCamelCase } from "@app/lib/fn";

import { SecretScanningFindingSeverity, SecretScanningFindingStatus } from "./secret-scanning-enums";

// A match as the scanner writes it to its report.
export type TSecretMatch = {
  Description: string;
  StartLine: number;
  EndLine: number;
  StartColumn: number;
  EndColumn: number;
  Match: string;
  Secret: string;
  File: string;
  SymlinkFile: string;
  Commit: string;
  Entropy: number;
  Author: string;
  Email: string;
  Date: string;
  Message: string;
  Tags: string[];
  RuleID: string;
  Fingerprint: string;
  FingerPrintWithoutCommitId: string;
  Attributes?: Record<string, string>;
};

// `secretValue` is only used to compute the finding's blind index before it is saved; it is never stored.
export type TScanMatch = {
  details: unknown;
  fingerprint: string;
  rule: string;
  severity: SecretScanningFindingSeverity;
  secretValue: string;
};

// A row of a scan's findings, with its secret value replaced by the value's blind index.
export type TFindingLocationRow = Omit<TScanMatch, "secretValue"> & { secretFindingBlindIndex: string | null };

// A place a scan matched, with the finding (the secret value) it belongs to: `id` and `status` are the finding's.
// `isNew` is false when an earlier scan saved the location first.
export type TScannedLocation = Pick<TFindingLocationRow, "fingerprint" | "rule" | "details"> & {
  id: string;
  status: SecretScanningFindingStatus;
  isNew: boolean;
};

export type TReopenedFinding = { id: string; rule: string };

const toFindingDetails = (match: TSecretMatch): unknown =>
  titleCaseToCamelCase({
    Description: match.Description,
    StartLine: match.StartLine,
    EndLine: match.EndLine,
    StartColumn: match.StartColumn,
    EndColumn: match.EndColumn,
    File: match.File,
    SymlinkFile: match.SymlinkFile,
    Commit: match.Commit,
    Entropy: match.Entropy,
    Author: match.Author,
    Email: match.Email,
    Date: match.Date,
    Message: match.Message,
    Tags: match.Tags,
    RuleID: match.RuleID,
    Fingerprint: match.Fingerprint,
    Link: match.Attributes?.url ?? ""
  });

const toScanMatch = (match: TSecretMatch, fingerprint: string): TScanMatch => ({
  details: toFindingDetails(match),
  fingerprint,
  severity: SecretScanningFindingSeverity.High,
  rule: match.RuleID,
  secretValue: match.Secret
});

// A match in a cloned repository's history, as a full scan saves it.
export const toHistoryScanMatch = (match: TSecretMatch): TScanMatch => {
  // A rule that matches only a file's path comes back without a fingerprint, so every such match in a repository
  // would share one place. This builds the one the scanner gives other matches.
  const finding = {
    ...match,
    Fingerprint: match.Fingerprint || `${match.Commit}:${match.File}:${match.RuleID}:${match.StartLine}`
  };

  return toScanMatch(finding, `${finding.Fingerprint}:${finding.StartColumn}`);
};

// A match in a pushed commit's file, already placed on the file's own lines. A full scan reaches the same fingerprint
// for the same place, so the two save one location.
export const toCommitScanMatch = (match: TSecretMatch): TScanMatch => {
  const fingerprint = `${match.Commit}:${match.File}:${match.RuleID}:${match.StartLine}:${match.StartColumn}`;

  return toScanMatch({ ...match, Fingerprint: fingerprint }, fingerprint);
};

// The covered places a scan has yet to count as matched: the ones it didn't match itself.
export const coveredFingerprintsLeft = (
  coveredFingerprints: string[],
  scannedLocations: Pick<TScannedLocation, "fingerprint">[]
): string[] => {
  const scannedFingerprints = new Set(scannedLocations.map(({ fingerprint }) => fingerprint));
  return coveredFingerprints.filter((fingerprint) => !scannedFingerprints.has(fingerprint));
};

export const commitShaOf = (fingerprint: string): string => fingerprint.split(":")[0];
