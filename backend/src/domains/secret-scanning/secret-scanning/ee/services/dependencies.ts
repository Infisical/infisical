import type { TReadOptions } from "@app/domains/lib/data-access";
import type { TTransactionRunner } from "@app/domains/lib/transactions";
import type { TActorContextService } from "@app/domains/platform/organizations/ce/module";
import type { OrderByDirection } from "@app/lib/types";

import type { TCommitBatch, TCommitBatchPlan } from "../models/commit-batches";
import type { DataSource, TDataSourceSettingsChanges } from "../models/data-source";
import type { Finding, TFindingRecord, TFindingTriageChanges } from "../models/finding";
import type { Resource, TResourceRecord } from "../models/resource";
import type { Scan, TScanRecord, TScanResumePoint, TScanTransition } from "../models/scan";
import type { ScanConfig } from "../models/scan-config";
import type {
  TFindingLocationRow,
  TReopenedFinding,
  TScanMatch,
  TScannedLocation,
  TSecretMatch
} from "../models/scan-match";
import type { TProviderResource } from "../models/scanned-resource";
import type {
  SecretScanningDataSource,
  SecretScanningFindingOrderBy,
  SecretScanningFindingStatus,
  SecretScanningResourceOrderBy,
  SecretScanningScanStatus,
  SecretScanningScanTrigger,
  SecretScanningScanType
} from "../models/secret-scanning-enums";
import type {
  TRealtimeScanDetails,
  TRealtimeScanPayload,
  TSecretScanningConnectedDataSource,
  TSecretScanningDataSourceCredentials
} from "../models/secret-scanning-types";
import type { TNotificationJob } from "./helpers/scan-queue-types";

export type { TSecretScanningPermissionService } from "./permission/service";

// Stores

export type TDataSourceDetails = {
  lastScannedAt: Date | null;
  lastScanStatus: SecretScanningScanStatus | null;
  lastScanStatusMessage: string | null;
  // Null when nothing was scanned yet.
  unresolvedFindings: number | null;
  resourceCount: number;
};

// Every fetch but the alert lookups (listByIds, findNamesInOrg) leaves out a data source with no connection, which
// nothing can scan.
export type TDataSourceStore = {
  findById(id: string, options?: TReadOptions): Promise<DataSource | null>;
  findByIdAndType(
    input: { id: string; type: SecretScanningDataSource },
    options?: TReadOptions
  ): Promise<DataSource | null>;
  findByName(input: { projectId: string; name: string }, options?: TReadOptions): Promise<DataSource | null>;
  findByConnectionId(connectionId: string, options?: TReadOptions): Promise<DataSource | null>;
  // Across the instance, since GitHub sends an installation's events once.
  findByGitHubInstallationId(installationId: string, options?: TReadOptions): Promise<DataSource | null>;
  listByProjectId(
    input: { projectId: string; type?: SecretScanningDataSource },
    options?: TReadOptions
  ): Promise<DataSource[]>;
  listWithDetailsByProjectId(
    input: { projectId: string; type?: SecretScanningDataSource },
    options?: TReadOptions
  ): Promise<{ dataSource: DataSource; details: TDataSourceDetails }[]>;
  listByIds(input: { projectId: string; ids: string[] }, options?: TReadOptions): Promise<DataSource[]>;
  // By data source ID.
  findNamesInOrg(input: { orgId: string; ids: string[] }, options?: TReadOptions): Promise<Map<string, string>>;
  // Throws DataSource.nameTaken when the project has one with the name.
  insert(dataSource: DataSource): Promise<DataSource>;
  // Writes only what `changes` holds: the data source is read from a replica, so saving all of it could undo a newer
  // change. Throws DataSource.nameTaken when the project has one with the name. Null when it's gone: the service treats
  // that as any other failed save, so it removes the webhook this change created and throws a plain Error (a 500).
  saveSettings(
    dataSource: DataSource,
    changes: TDataSourceSettingsChanges & { encryptedCredentials?: Buffer | null }
  ): Promise<DataSource | null>;
  // This and the two below throw when it's gone, so the transaction rolls back and the caller reverts its webhook change.
  saveCredentials(input: { dataSourceId: string; encryptedCredentials: Buffer }): Promise<void>;
  markDisconnected(dataSourceId: string): Promise<void>;
  // Cascades to its resources and scans, and to findings still pointing at them: call detachResources first.
  deleteById(id: string): Promise<void>;
};

export type TResourceDetails = {
  lastScannedAt: Date | null;
  lastScanStatus: SecretScanningScanStatus | null;
  lastScanStatusMessage: string | null;
  unresolvedFindings: number;
};

export type TResourceFilter = {
  search?: string;
  orderBy: SecretScanningResourceOrderBy;
  orderDirection: OrderByDirection;
  offset: number;
  limit: number;
};

export type TResourceStore = {
  findById(id: string, options?: TReadOptions): Promise<Resource | null>;
  findInDataSource(
    input: { dataSourceId: string } & ({ id: string } | { externalId: string }),
    options?: TReadOptions
  ): Promise<Resource | null>;
  listByDataSourceId(dataSourceId: string, options?: TReadOptions): Promise<Resource[]>;
  searchWithDetails(
    input: { dataSourceId: string; filter: TResourceFilter },
    options?: TReadOptions
  ): Promise<{ resources: (TResourceRecord & TResourceDetails)[]; totalCount: number }>;
  // Only call it in a transaction. Locks the rows until it ends, in ID order, so two requests can't both see no scan in
  // flight and queue the same resource twice.
  listByDataSourceIdForUpdate(input: { dataSourceId: string; externalId?: string }): Promise<Resource[]>;
  // One the data source already has keeps its ID and takes the new name.
  upsertMany(resources: Resource[]): Promise<Resource[]>;
  // Null when it's gone.
  saveName(resource: Resource): Promise<Resource | null>;
  // Cascades to its scans, and to findings still pointing at it: call detachResources first.
  deleteById(id: string): Promise<void>;
};

export type TScanDetails = { unresolvedFindings: number; resolvedFindings: number; resourceName: string };

// A scan with where it belongs, for work that starts from the scan alone.
export type TPlacedScan = { scan: Scan; resourceName: string; dataSourceId: string };

export type TAlertScan = {
  scanId: string;
  scanType: SecretScanningScanType;
  scanTrigger: SecretScanningScanTrigger | null;
  resourceName: string;
  dataSourceId: string;
  dataSourceName: string;
  dataSourceType: SecretScanningDataSource;
};

export type TScanStore = {
  findById(id: string, options?: TReadOptions): Promise<Scan | null>;
  listByDataSourceId(dataSourceId: string, options?: TReadOptions): Promise<Scan[]>;
  listWithDetailsByDataSourceId(dataSourceId: string, options?: TReadOptions): Promise<(TScanRecord & TScanDetails)[]>;
  // Full scans of the resources that are queued or scanning.
  listInFlightFullScans(resourceIds: string[], options?: TReadOptions): Promise<Scan[]>;
  // From the primary, oldest first: scans that made no progress since `before`, falling back to when they started and
  // then when they were created, plus realtime scans still queued since then. A queued full scan isn't one: its job is
  // sent again instead.
  listStuck(input: { before: Date; limit: number }): Promise<TPlacedScan[]>;
  // From the primary, oldest first.
  listFullScansQueuedBefore(input: { before: Date; limit: number }): Promise<TPlacedScan[]>;
  // From the primary: the event is emitted in the transaction that closes the scan, and an empty read is terminal, so
  // a lagging replica would swallow the alert.
  listForAlert(input: {
    projectId: string;
    dataSourceId: string;
    scanIds: string[];
    scanTriggers?: SecretScanningScanTrigger[];
  }): Promise<TAlertScan[]>;
  // The database sets the created time, not the model: countNewUnresolvedByScanId compares it with the findings', which
  // the database sets too.
  insertMany(scans: Scan[]): Promise<Scan[]>;
  // One UPDATE guarded on the transition's statuses. False when the scan is gone or in none of them, and then nothing
  // changed.
  transition(scanId: string, transition: TScanTransition): Promise<boolean>;
};

export type TFindingScope = { projectId: string } & ({ resourceIds: string[] } | { dataSourceId: string });

export type TFindingFilter = {
  status?: SecretScanningFindingStatus;
  dataSourceId?: string;
  resourceId?: string;
  scanId?: string;
  orderBy: SecretScanningFindingOrderBy;
  orderDirection: OrderByDirection;
  offset: number;
  limit: number;
};

export type TFindingResource = {
  id: string;
  name: string;
  dataSourceId: string;
  dataSourceName: string;
  dataSourceType: SecretScanningDataSource;
  locationCount: number;
};

export type TFindingWithDetails = TFindingRecord & {
  projectId: string;
  dataSourceId: string;
  dataSourceName: string;
  dataSourceType: SecretScanningDataSource;
  resourceName: string;
  locationCount: number;
  // The one the filter asked for comes first.
  resources: TFindingResource[];
};

// One place a finding's secret was found: a line of a file in a commit of a resource.
export type TFindingLocation = {
  id: string;
  findingId: string;
  resourceId: string;
  scanId: string;
  fingerprint: string;
  rule: string;
  details: unknown;
  createdAt: Date;
};

export type TScanCounts = { locations: number; findings: number; unresolvedFindings: number };

// Findings and their locations, which change together under the same locks. Every method that locks more than one
// finding locks them in ID order, so two of them can't each hold a finding the other waits for.
export type TFindingStore = {
  /**
   * Saves what a scan found in one resource, by the rules in models/finding-merge.ts. A location the resource already has
   * is left as it is, so rescanning history changes nothing. A new location creates its value's finding, or reopens it
   * if it was resolved. False positives and ignored findings only gain the location.
   *
   * Returns every row's finding, including rows an earlier scan saved, and the findings this call reopened.
   *
   * The database sets a new finding's created time, not the model: countNewUnresolvedByScanId compares it with the
   * scan's, which the database sets too.
   *
   * Only call it in a transaction. Holds until it ends, in this order: the resource's lock, the project's lock when a
   * value has to be looked up, then the findings.
   */
  persistLocations(input: {
    projectId: string;
    resourceId: string;
    scanId: string;
    rows: TFindingLocationRow[];
  }): Promise<{ scannedLocations: TScannedLocation[]; reopenedFindings: TReopenedFinding[] }>;
  /**
   * Call it in the transaction that deletes the scope, before the delete: a finding still found elsewhere is pointed
   * off the deleted resources, or the cascade would delete it.
   *
   * Takes the project's lock and never a resource's: scans take a resource's lock and then the project's, so waiting on
   * a resource's while holding the project's could deadlock with them.
   */
  detachResources(scope: TFindingScope): Promise<void>;
  // Detaches up to `limit` of the scope's findings and returns how many it took, less than `limit` when none are left.
  // Run it until then before the transaction that deletes the scope: every scan saving findings in the project waits on
  // the project's lock, so one transaction must not hold it for all of a large scope's findings. Only call it in a
  // transaction of its own, since it also sets a statement timeout for the rest of the transaction.
  detachResourcesBatch(scope: TFindingScope, limit: number): Promise<number>;
  // Only call it in a transaction. Locks the finding until it ends. A finding merged into another is found by the ID it
  // had, which its oldest location keeps.
  findByIdOrLocationIdForUpdate(id: string): Promise<Finding | null>;
  // Same, for the findings of `ids` that have a place in the resource. In ID order.
  listByIdsOrLocationIdsForUpdate(input: { resourceId: string; ids: string[] }): Promise<Finding[]>;
  // Undefined leaves a column unchanged.
  saveTriage(findingIds: string[], changes: TFindingTriageChanges): Promise<void>;
  // The locations the scan was the first to save, and their findings. Outside a transaction it reads the primary.
  countByScanId(scanId: string): Promise<TScanCounts>;
  // Unresolved findings the scan created. One it created and then merged an older finding into isn't new. Outside a
  // transaction it reads the primary.
  countNewUnresolvedByScanId(scanId: string): Promise<number>;
  countByProjectId(
    input: { projectId: string; status?: SecretScanningFindingStatus },
    options?: TReadOptions
  ): Promise<number>;
  searchByProjectId(
    input: { projectId: string; filter: TFindingFilter },
    options?: TReadOptions
  ): Promise<{ findings: TFindingWithDetails[]; totalCount: number }>;
  findByIdWithDetails(findingId: string, options?: TReadOptions): Promise<TFindingWithDetails | null>;
  // Newest first.
  listLocations(
    input: { findingId: string; resourceId?: string; offset: number; limit: number },
    options?: TReadOptions
  ): Promise<{ locations: (TFindingLocation & { resourceName: string })[]; totalCount: number }>;
  // Locations earlier scans saved, so none of them is new. Outside a transaction it reads the primary.
  listScannedLocations(input: { resourceId: string; fingerprints: string[] }): Promise<TScannedLocation[]>;
  listResourcesOfFindings(
    findingIds: string[],
    options?: TReadOptions
  ): Promise<{ findingId: string; id: string; name: string }[]>;
};

export type TScanConfigStore = {
  findByProjectId(projectId: string, options?: TReadOptions): Promise<ScanConfig | null>;
  // Inserts it, or replaces the content of the one the project has.
  save(config: ScanConfig): Promise<ScanConfig>;
};

export type TSecretScanningStores = {
  dataSourceStore: TDataSourceStore;
  resourceStore: TResourceStore;
  scanStore: TScanStore;
  findingStore: TFindingStore;
  scanConfigStore: TScanConfigStore;
};

export type TSecretScanningTransactionRunner = TTransactionRunner<TSecretScanningStores>;

// Caches

// Full scans of one resource are serialized across pods by a lease holding the ID of the scan that owns it. A retry or
// a stalled-job recovery carries the same scan ID, so it reclaims its own lease.
export type TFullScanLeaseCache = {
  // Also renews. False when another scan holds it.
  acquire(input: { resourceId: string; scanId: string }): Promise<boolean>;
  // Leaves a lease another scan holds.
  release(input: { resourceId: string; scanId: string }): Promise<void>;
};

// A data source's webhook lives both with the provider and in its stored credentials, so changes that can touch it
// run one at a time; two at once would each act on the same credentials and undo each other's webhook.
export type TDataSourceMutexCache = {
  // Throws StateConflictError when another change holds it. A failed release is only logged, since a slow provider can
  // outlive the lock's TTL.
  runExclusive<T>(dataSourceId: string, work: () => Promise<T>): Promise<T>;
};

// Clients

export type TScannerConfigFile = { path: string; content: string };

// The infisical and git CLIs, and the files they work on. A process that fails or runs over its time limit throws
// SecretScanningExecError.
export type TScannerClient = {
  createTempFolder(): Promise<string>;
  deleteTempFolder(path: string): Promise<void>;
  writeConfig(input: { folder: string; content: string }): Promise<TScannerConfigFile>;
  isConfigValid(content: string): Promise<boolean>;
  // Null when it can't be read, which is not remembered, so the next call tries again.
  getVersion(): Promise<string | null>;

  // Bare. The URL carries the credentials.
  cloneRepository(input: { cloneUrl: string; repoPath: string }): Promise<void>;
  // Call it before cloning, since a clone too large to scan has already cost its time, network and disk. Never fails a
  // scan because the size couldn't be read: assertClonedSizeWithinLimit applies the same limit after the clone.
  assertReportedSizeWithinLimit(
    resourceName: string,
    readSizeBytes: () => Promise<number | string | null | undefined>
  ): Promise<void>;
  // Returns the size, or undefined when git doesn't report it. A failed measurement throws only while a limit is set.
  assertClonedSizeWithinLimit(input: { resourceName: string; repoPath: string }): Promise<number | undefined>;
  // Both git history commands fail on a repository with none, so check first.
  hasCommits(repoPath: string): Promise<boolean>;
  planCommitBatches(input: {
    repoPath: string;
    batchSize: number;
    resumePoint: TScanResumePoint | null;
  }): Promise<TCommitBatchPlan>;
  // The whole history without a batch.
  scanHistory(input: {
    repoPath: string;
    findingsPath: string;
    configPath?: string;
    batch?: TCommitBatch;
  }): Promise<TScanMatch[]>;

  scanContent(content: string, configPath?: string): Promise<TSecretMatch[]>;
  // One scan of all the items, with each match's item.
  scanContents<T>(
    items: T[],
    getContent: (item: T) => string,
    configPath?: string
  ): Promise<{ item: T; match: TSecretMatch }[]>;
  // False also when the scan couldn't run, so that never blocks a secret from being saved.
  containsSecret(input: { folder: string; content: string; configPath?: string }): Promise<boolean>;
  // A unified diff from its first hunk, with only the changed lines; empty when nothing changed.
  buildPatch(input: { before: Buffer; after: Buffer }): Promise<string>;
};

export type TScanReportCompletion = { findings: TScannedLocation[]; details?: TRealtimeScanDetails };

/**
 * Reports a scan back to where it was requested, such as a check run on a GitHub pull request. Every method but
 * getCompletedScanMetadata is called after the scan's own state is saved and must not throw, since a provider outage
 * can't change the scan's outcome.
 */
export type TScanReport = {
  start(): Promise<void>;
  // Called in the transaction that saves the findings and completes the scan, which saves what it returns on the scan.
  // It must not call the provider.
  getCompletedScanMetadata(completion: TScanReportCompletion): unknown;
  // `findings` are every location the scan matched, with the status its finding was triaged to.
  complete(completion: TScanReportCompletion): Promise<void>;
  fail(input: { reason: string; isTimedOut?: boolean }): Promise<void>;
  cancel(): Promise<void>;
};

// Hooks it adds exist before the change is saved, so call revert if the save fails; hooks it drops are only removed by
// finalize, after the save.
export type TProviderWebhookChange = {
  credentials: TSecretScanningDataSourceCredentials;
  finalize(): Promise<void>;
  revert(): Promise<void>;
};

// One provider's repositories and webhooks. A refusal the customer can act on is a RuleViolationError; any other
// failure is thrown as it came.
export type TScanProviderClient = {
  listResources(dataSource: TSecretScanningConnectedDataSource): Promise<TProviderResource[]>;
  // Looks up the one resource, never the provider's whole list. Undefined when the provider no longer has it or the
  // connection can't see it. A GitHub installation's token reads every public repository, so for GitHub also when the
  // repository isn't in the installation. With `applyListFilters`, also when listResources would not return it (GitLab:
  // archived, or outside the data source's group or the user's memberships).
  findResourceName(input: {
    dataSource: TSecretScanningConnectedDataSource;
    externalId: string;
    applyListFilters: boolean;
  }): Promise<string | undefined>;
  // Returns the clone's path.
  cloneResource(input: {
    dataSource: TSecretScanningConnectedDataSource;
    resourceName: string;
    folder: string;
  }): Promise<string>;
  scanChanges(input: {
    dataSource: TSecretScanningConnectedDataSource;
    resourceName: string;
    payload: TRealtimeScanPayload;
    config?: TScannerConfigFile;
  }): Promise<{ findings: TScanMatch[]; details?: TRealtimeScanDetails }>;

  // The app installation whose events the data source receives. Only providers whose events come through one have it.
  getInstallationId?(connection: TSecretScanningConnectedDataSource["connection"]): string;
  // Registers the webhook of a data source not saved yet, so its events reach no data source until bindWebhook. Call it
  // only when DataSource.isWebhookRequired. Undefined for GitHub, whose events come through the app installation, and
  // for a GitLab account, which hooks each project as it is added.
  registerWebhook(
    dataSource: TSecretScanningConnectedDataSource
  ): Promise<TSecretScanningDataSourceCredentials | undefined>;
  // Points it at the data source, inside the transaction that inserts it. A failure rolls the row and its alerts back,
  // then the caller removes the webhook and only logs a failed removal.
  bindWebhook(input: {
    dataSource: TSecretScanningConnectedDataSource;
    credentials: TSecretScanningDataSourceCredentials;
  }): Promise<void>;
  // Registers and binds the webhook of a saved data source. Call it only when DataSource.isWebhookRequired. When it
  // fails part way it removes what it registered, since the caller never gets the credentials to do it. Undefined for
  // GitHub, and for a GitLab account with no resources.
  createWebhook(input: {
    dataSource: TSecretScanningConnectedDataSource;
    resourceNames: string[];
  }): Promise<TSecretScanningDataSourceCredentials | undefined>;
  // Only providers that can hook each resource have it. Call it only when DataSource.isWebhookRequired. When it fails
  // part way it removes the hooks it added. Undefined when nothing changes.
  updateWebhook?(input: {
    dataSource: TSecretScanningConnectedDataSource;
    resourceNames: string[];
    credentials: TSecretScanningDataSourceCredentials;
  }): Promise<TProviderWebhookChange | undefined>;
  // A provider that refuses is only logged. Still throws when the provider can't be signed in to.
  removeWebhook(input: {
    dataSource: TSecretScanningConnectedDataSource;
    credentials: TSecretScanningDataSourceCredentials;
  }): Promise<void>;

  // Built from the job payload, so a scan whose data source was deleted can still close its report.
  getRealtimeScanReport?(payload: TRealtimeScanPayload): TScanReport | undefined;
  // Built from the saved scan, for a scan whose worker died before it could close its report.
  getScanReport?(input: { scan: Scan; dataSource: DataSource; resourceName: string }): TScanReport | undefined;
};

export type TScanProviderClients = Record<SecretScanningDataSource, TScanProviderClient>;

type TGitHubRepositoryRef = { installationId: string; repositoryFullName: string };

// The check runs on pull requests that don't belong to a running scan. A scan's own check is its TScanReport.
export type TGitHubChecksClient = {
  // Returns the check run's ID. `scanId` comes back on every event for the check, which is how a re-run finds the scan
  // it repeats.
  createCheckRun(
    input: TGitHubRepositoryRef & { headSha: string; scanId: string; detailsUrl?: string }
  ): Promise<number>;
  // Completed on creation, so a required check doesn't block the pull request. False when the commit already has a check
  // of ours, which keeps its result: otherwise pushing a scanned head to a fork and opening a pull request from it would
  // turn a failed check into a skipped one.
  createSkippedCheckRun(
    input: TGitHubRepositoryRef & { headSha: string; title: string; summary: string }
  ): Promise<boolean>;
  // The external ID of our newest check run. Null when there is none.
  findLatestExternalIdInSuite(input: TGitHubRepositoryRef & { checkSuiteId: number }): Promise<string | null>;
  findLatestExternalIdOnCommit(input: TGitHubRepositoryRef & { commitSha: string }): Promise<string | null>;
};

// Helpers other services take

// Webhook credentials, as JSON under the project's data key.
export type TWebhookCredentialCipher = {
  // Gets the project's key once. Call it before createWebhook or updateWebhook, so a KMS failure can't leave a hook
  // behind whose credentials were never saved.
  forProject(projectId: string): Promise<TProjectWebhookCredentialCipher>;
};

export type TProjectWebhookCredentialCipher = {
  encrypt(credentials: TSecretScanningDataSourceCredentials): Buffer;
  decrypt(encryptedCredentials: Buffer): TSecretScanningDataSourceCredentials;
};

export type TSecretScanningLegacyPorts = {
  // Sends the notification of a job a pod of the previous release queued. Its scan emitted no alert, so dropping the job
  // would lose the notification. Only called when the job's data source still exists. May throw, and then the job is
  // retried.
  processNotification(job: TNotificationJob): Promise<void>;
  // Fire and forget: must not throw or be waited for.
  recordScanCompleted(input: {
    projectId: string;
    orgId?: string;
    type: SecretScanningDataSource;
    scanType: SecretScanningScanType;
    findingCount: number;
  }): void;
  // The top-level one, since its contexts carry the org's audit settings.
  actorContextService: Pick<TActorContextService, "system">;
};
