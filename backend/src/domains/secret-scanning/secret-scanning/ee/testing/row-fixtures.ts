import { randomUUID } from "node:crypto";

import { TDataSourceRecord } from "../models/data-source";
import { TFindingRecord } from "../models/finding";
import { TResourceRecord } from "../models/resource";
import { TScanRecord } from "../models/scan";
import { TFindingLocationRow } from "../models/scan-match";
import {
  SecretScanningDataSource,
  SecretScanningFindingSeverity,
  SecretScanningFindingStatus,
  SecretScanningScanStatus,
  SecretScanningScanTrigger,
  SecretScanningScanType
} from "../models/secret-scanning-enums";
import { TFindingLocation } from "../services/dependencies";

const uniqueName = (prefix: string) => `${prefix}-${randomUUID().slice(0, 8)}`;

export const buildDataSourceRecord = (
  overrides: Partial<TDataSourceRecord> & Pick<TDataSourceRecord, "projectId" | "connectionId">
): TDataSourceRecord => ({
  id: randomUUID(),
  externalId: null,
  name: uniqueName("source"),
  description: null,
  type: SecretScanningDataSource.GitHub,
  config: { includeRepos: ["*"], isScanMergeCommitsEnabled: false } as TDataSourceRecord["config"],
  encryptedCredentials: null,
  isAutoScanEnabled: true,
  createdAt: new Date(),
  updatedAt: new Date(),
  isDisconnected: false,
  isHistoricalScanEnabled: true,
  isScanNewCommitsEnabled: true,
  isDiscoveryEnabled: true,
  ...overrides
});

export const buildResourceRecord = (
  overrides: Partial<TResourceRecord> & Pick<TResourceRecord, "dataSourceId">
): TResourceRecord => ({
  id: randomUUID(),
  externalId: randomUUID(),
  name: uniqueName("acme/repo"),
  createdAt: new Date(),
  updatedAt: new Date(),
  ...overrides
});

export const buildScanRecord = (overrides: Partial<TScanRecord> & Pick<TScanRecord, "resourceId">): TScanRecord => ({
  id: randomUUID(),
  status: SecretScanningScanStatus.Completed,
  statusMessage: null,
  type: SecretScanningScanType.Historical,
  createdAt: new Date(),
  startedAt: null,
  lastScannedCommit: null,
  progressUpdatedAt: null,
  lastScannedCommitDigest: null,
  triggeredByUserId: null,
  completedAt: null,
  trigger: SecretScanningScanTrigger.Manual,
  metadata: null,
  ...overrides
});

export const buildFindingRecord = (
  overrides: Partial<TFindingRecord> & Pick<TFindingRecord, "resourceId" | "scanId">
): TFindingRecord => ({
  id: randomUUID(),
  fingerprint: `${randomUUID()}:config.yml:generic-api-key:1:1`,
  details: { author: "dev" },
  createdByScanId: overrides.scanId,
  rule: "generic-api-key",
  severity: SecretScanningFindingSeverity.High,
  confidence: null,
  secretFindingBlindIndex: null,
  status: SecretScanningFindingStatus.Unresolved,
  triageComment: null,
  triagedByUserId: null,
  triagedAt: null,
  resolvedAt: null,
  lastDetectedAt: new Date(),
  createdAt: new Date(),
  updatedAt: new Date(),
  ...overrides
});

export const buildLocationRecord = (
  overrides: Partial<TFindingLocation> & Pick<TFindingLocation, "findingId" | "resourceId" | "scanId">
): TFindingLocation => ({
  id: randomUUID(),
  fingerprint: `${randomUUID()}:config.yml:generic-api-key:1:1`,
  rule: "generic-api-key",
  details: { author: "dev" },
  createdAt: new Date(),
  ...overrides
});

// What a scan saves for one match.
export const buildLocationRow = (overrides: Partial<TFindingLocationRow> = {}): TFindingLocationRow => ({
  fingerprint: `${randomUUID()}:config.yml:generic-api-key:1:1`,
  details: { author: "dev" },
  rule: "generic-api-key",
  severity: SecretScanningFindingSeverity.High,
  secretFindingBlindIndex: randomUUID().replaceAll("-", ""),
  ...overrides
});
