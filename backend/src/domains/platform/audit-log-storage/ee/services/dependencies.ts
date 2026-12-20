import type { IdentityAuthMethod, TAuditLogs } from "@app/db/schemas";
import type { TActorContext } from "@app/domains/lib/actor-context";
import type { TReadOptions } from "@app/domains/lib/data-access";
import type { TStoreLocks } from "@app/domains/lib/transactions";
import type { AuditLogEventClass, EventType } from "@app/domains/platform/audit-log-core/ce/module";

import type { TMetadataScope, TStreamEventPayload } from "../../ce/services/dependencies";
import type { AuditLogFilter } from "../models/audit-log-filter";
import type { AuditLogStream, LogProvider } from "../models/audit-log-stream";
import type { EventClassOverrides, TEventClassOverridesRecord } from "../models/event-class-overrides";
import type { StreamDelivery, TLogStreamBatchLimit } from "../models/stream-delivery";

// A stream's flush job payload. Old pods read the provider from it and skip a job without one, so only add optional
// fields.
export type TStreamFlushJob = { streamId: string; orgId: string; provider: string };

export type { TLogStreamBatchLimit } from "../models/stream-delivery";

export type TAuditLogStorageBackend = "postgres" | "clickhouse";

// Where stored audit logs go: Postgres or ClickHouse. Inserts are idempotent on id, so a retried batch is safe.
export type TAuditLogWriter = {
  readonly backend: TAuditLogStorageBackend;
  insertBatch(rows: TAuditLogs[]): Promise<void>;
};

export type TAuditLogStore = {
  insertBatch(rows: TAuditLogs[]): Promise<void>;
  // Deletes up to `limit` logs that expired before `before`, answering how many it deleted. Bounds its own statement
  // time, so it runs inside a transaction.
  deleteExpired(before: Date, limit: number): Promise<number>;
  // From the table statistics, partitions included; cheap but approximate.
  getApproximateRowCount(options?: TReadOptions): Promise<number>;
};

export type TAuditLogStores = {
  auditLogStore: TAuditLogStore;
  locks: TStoreLocks;
};

// Receives every batch ingestion stores (the log streams' stream events). A failure leaves the batch in the buffer,
// so the next drain stores and delivers it again: deliver must be idempotent on the log id.
export type TAuditLogConsumer = {
  // For logs only.
  name: string;
  deliver(rows: TAuditLogs[]): Promise<void>;
};

export type TAuditLogIngestionMetrics = {
  recordPersisted(params: { backend: TAuditLogStorageBackend; outcome: "success" | "failure"; seconds: number }): void;
};

// A provider's credentials as the API takes them; each provider client knows its own shape.
export type TLogStreamCredentials = Record<string, unknown>;

export type TLogStreamProviderOption = { name: string; provider: LogProvider };

// One log stream destination (Datadog, Splunk, ...).
export type TLogStreamProviderClient = {
  readonly option: TLogStreamProviderOption;
  readonly batchLimit: TLogStreamBatchLimit;
  // Test-sends to the destination and answers the credentials to store. Throws RuleViolationError when the
  // destination refuses them or can't be reached.
  validateCredentials(credentials: TLogStreamCredentials): Promise<TLogStreamCredentials>;
  // An update sends back the masked values the API showed for write-only fields; this puts the stored values back.
  // readStored is called only when the update needs it, so an update with no masked values never decrypts.
  restoreMaskedValues?(
    credentials: TLogStreamCredentials,
    readStored: () => Promise<TLogStreamCredentials>
  ): Promise<TLogStreamCredentials>;
  sendBatch(credentials: TLogStreamCredentials, events: TStreamEventPayload[]): Promise<void>;
  // Only for providers with single delivery (custom, Cribl).
  sendOne?(credentials: TLogStreamCredentials, event: TStreamEventPayload): Promise<void>;
  // The host only, for audit events, since a full URL (Sumo Logic's) can carry a token.
  destinationHost(credentials: TLogStreamCredentials): string;
};

export type TStreamCredentialCipher = {
  encrypt(orgId: string, credentials: TLogStreamCredentials): Promise<Buffer>;
  decrypt(orgId: string, encryptedCredentials: Buffer): Promise<TLogStreamCredentials>;
};

// An edit always replaces the credentials, which just passed validateCredentials, so it also starts health tracking
// over: a stream that is still broken alerts again instead of staying silent behind its old failingSince. Undefined
// streamMode or filters leave the stored value.
export type TAuditLogStreamStore = {
  insert(stream: AuditLogStream): Promise<AuditLogStream>;
  // Null when the stream is gone.
  update(stream: AuditLogStream): Promise<AuditLogStream | null>;
  // Null when the stream is gone.
  deleteById(id: string): Promise<AuditLogStream | null>;
  // Pass { readFrom: ReadFrom.Primary } where a stale read changes the outcome: an update's session activity check
  // and delivery, which must use the destination and settings saved together.
  findById(id: string, options?: TReadOptions): Promise<AuditLogStream | null>;
  // Locks the row until the transaction ends.
  findByIdForUpdate(id: string): Promise<AuditLogStream | null>;
  // The alert provider reads from the primary: its event is emitted in the transaction that flips the stream to
  // failing, and an empty read is terminal, so a lagging replica would swallow the alert.
  findManyInOrg(input: { ids: string[]; orgId: string }, options?: TReadOptions): Promise<AuditLogStream[]>;
  // Across orgs, for workers that act on streams by id alone.
  findManyByIds(ids: string[], options?: TReadOptions): Promise<AuditLogStream[]>;
  // Session activity targets read from the primary, since a chunk skipped on a replica that hasn't seen a stream
  // turn activity on is never revisited.
  listByOrg(orgId: string, options?: TReadOptions): Promise<AuditLogStream[]>;
  listByOrgIds(orgIds: string[], options?: TReadOptions): Promise<AuditLogStream[]>;
  // Records a failed delivery. Answers failingSince only on the healthy to failing edge, so a stream that stays down
  // alerts once; otherwise null, and only lastDeliveryError of a stream already failing changes.
  markFailing(input: { streamId: string; errorMessage: string }): Promise<Date | null>;
  // Writes nothing to a healthy stream, since it runs after every clean batch.
  clearFailing(streamId: string): Promise<void>;
};

// The stores on the main database. Never in a transaction with the audit log database's.
export type TAuditLogStreamsStores = {
  auditLogStreamStore: TAuditLogStreamStore;
  streamDeliveryStore: TStreamDeliveryStore;
  locks: TStoreLocks;
};

export type TLogStreamProviderClients = Record<LogProvider, TLogStreamProviderClient>;

export type TNewStreamDelivery = { streamId: string; orgId: string; payload: TStreamEventPayload };

export type TOverdueStream = { streamId: string; orgId: string; provider: string };

// The log stream outbox, on the main database.
export type TStreamDeliveryStore = {
  // Skips a payload the stream already holds, delivered or not. Writes in chunks, so call it in a transaction.
  insertMany(deliveries: TNewStreamDelivery[]): Promise<void>;
  // Marks up to limit of the stream's due deliveries processing, picking the oldest due first. Concurrent claims
  // never share one. Locks, then updates, so call it in a transaction.
  claimBatch(streamId: string, limit: number): Promise<StreamDelivery[]>;
  // Delivered rows stay as the dedup guard, retries wait out their backoff and dropped rows are deleted. One
  // statement per outcome, so call it in a transaction.
  saveOutcomes(deliveries: StreamDelivery[]): Promise<void>;
  // Locks deliveries claimed longer ago than thresholdMs until the transaction ends. Sets a statement timeout for
  // the rest of that transaction only, so it does not cover work run after the commit. Only call it inside one.
  lockStaleClaims(input: { thresholdMs: number; limit: number }): Promise<StreamDelivery[]>;
  // Streams that still exist and have a delivery due.
  findStreamsWithOverdueDeliveries(options?: TReadOptions): Promise<TOverdueStream[]>;
  // One batch of delivered rows past the retention, by the database clock.
  deleteDeliveredOlderThan(input: { retentionMs: number; batchSize: number }): Promise<number>;
  // One batch of a deleted stream's rows, under a statement timeout, so call it in a transaction.
  deleteOrphanedBatch(batchSize: number): Promise<number>;
};

export type TStreamFlushDebounceCache = {
  // True for the first caller in the window.
  claim(streamId: string, windowMs: number): Promise<boolean>;
};

export type TStreamDeliveryMetrics = {
  recordDelivery(params: { provider: string; outcome: "success" | "failure"; seconds: number }): void;
  // Events gone for good. provider is null when the stream was already deleted.
  recordDropped(params: { streamId: string; provider: string | null; count: number }): void;
};

export type TAuditLogPage = { limit: number; offset: number };

// What a read asks for: the caller's filter, narrowed by each scope (a log must match all of them).
export type TAuditLogRead = { filter: AuditLogFilter; scopes: TMetadataScope[] };

export type TAuditLogDateActorCount = { date: string; actor: string; actorMetadata: unknown; count: number };

export type TAuditLogActorCount = { actor: string; actorMetadata: unknown; count: number };

// Where stored audit logs are read from: Postgres or ClickHouse, whichever they are stored in. Read options only
// apply to Postgres.
export type TAuditLogReader = {
  readonly backend: TAuditLogStorageBackend;
  // Newest first. ClickHouse stores no project name, so its logs come back with projectName null.
  find(read: TAuditLogRead, page: TAuditLogPage, options?: TReadOptions): Promise<TAuditLogView[]>;
  // How many logs match, counting at most `limit`.
  countMatches(read: TAuditLogRead, limit: number, options?: TReadOptions): Promise<number>;
  countProjectEventsByDateAndActor(
    query: TProjectAuditLogEventCountQuery,
    options?: TReadOptions
  ): Promise<TAuditLogDateActorCount[]>;
  countProjectEventsByAuthMethod(
    query: TProjectAuditLogEventCountQuery,
    options?: TReadOptions
  ): Promise<TAuditLogActorCount[]>;
};

// Only ClickHouse can count across an org's logs.
export type TClickHouseAuditLogReader = TAuditLogReader & {
  countOrgEventsByDate(query: TAuditLogEventCountQuery): Promise<{ date: string; count: number }[]>;
  countOrgIdentityEventsByAuthMethod(
    query: TAuditLogEventCountQuery
  ): Promise<{ authMethod: IdentityAuthMethod; count: number }[]>;
};

// An org's own settings (projectId null), or one of its projects'.
export type TAuditLogSettingsScope = { orgId: string; projectId: string | null };

export type TAuditLogSettingsStore = {
  findOverrides(scope: TAuditLogSettingsScope, options?: TReadOptions): Promise<EventClassOverrides>;
  // Replaces every setting of the scope.
  replaceOverrides(scope: TAuditLogSettingsScope, overrides: EventClassOverrides): Promise<void>;
};

// Frozen ids, shared with pods of the previous release.
export type TAuditLogSettingsLocks = {
  settingsUpdate(scopeId: string): Promise<void>;
};

// On the main database.
export type TAuditLogSettingsStores = {
  auditLogSettingsStore: TAuditLogSettingsStore;
  auditLogSettingsLocks: TAuditLogSettingsLocks;
  locks: TStoreLocks;
};

// Frozen: the cached value pods of the previous release read and write.
export type TCachedOrgAuditLogSettings = {
  overrides: TEventClassOverridesRecord;
  shouldUseNewPrivilegeSystem: boolean;
};

// Losing an entry only costs a database read, so a failed cache call is logged and read as a miss.
export type TAuditLogSettingsCache = {
  read(
    orgId: string,
    projectId?: string
  ): Promise<{ org: TCachedOrgAuditLogSettings | null; project: TEventClassOverridesRecord | null }>;
  saveOrg(orgId: string, settings: TCachedOrgAuditLogSettings): Promise<void>;
  saveProject(orgId: string, projectId: string, overrides: TEventClassOverridesRecord): Promise<void>;
  invalidate(scope: TAuditLogSettingsScope): Promise<void>;
};

export type TAuditLogVolumeAlertCache = {
  // 0 when no alert was sent within the last week.
  findLastAlertedRowCount(): Promise<number>;
  saveLastAlertedRowCount(rowCount: number): Promise<void>;
};

export type TAuditLogAiFilterIdentityMatch = { identity: { id: string; name: string } };

// Org Management's identityOrgMembershipService. Refuses an actor who may not read identities with a
// PermissionDeniedError, and an identity outside the org with an EntityNotFoundError.
export type TOrgIdentitySearch = {
  listMemberships(input: {
    actor: TActorContext;
    identityName: string;
    limit: number;
  }): Promise<{ docs: TAuditLogAiFilterIdentityMatch[] }>;
  getMembership(input: { actor: TActorContext; identityId: string }): Promise<TAuditLogAiFilterIdentityMatch>;
};

// Project Management's identityProjectMembershipService, with the same refusals for the project.
export type TProjectIdentitySearch = {
  listMemberships(input: {
    actor: TActorContext;
    projectId: string;
    identityName: string;
    limit: number;
  }): Promise<{ docs: TAuditLogAiFilterIdentityMatch[] }>;
  getMembership(input: {
    actor: TActorContext;
    projectId: string;
    identityId: string;
  }): Promise<TAuditLogAiFilterIdentityMatch>;
};

// Secrets' secretsEnvironmentService: each project's live environments. No access check.
export type TProjectEnvironments = {
  findLiveEnvironments(projectIds: string[]): Promise<Map<string, { slug: string; name: string }[]>>;
};

// provider is what the stream's flush job needs, so a producer hands it back with each row.
export type TStreamActivityTarget = { streamId: string; orgId: string; provider: string; includeOutput: boolean };

export type TStreamEventRow = { streamId: string; orgId: string; provider: string; payload: TStreamEventPayload };

// For producers that send events straight to streams (PAM session activity).
export type TStreamEventService = {
  // The org's streams that receive session activity, read from the primary so a stream just turned on is seen.
  listActivityTargets(orgId: string): Promise<TStreamActivityTarget[]>;
  // Queues each payload for its stream. Idempotent on (stream, payload id).
  enqueueStreamEvents(rows: TStreamEventRow[]): Promise<void>;
};

// A stored audit log as a read returns it.
export type TAuditLogView = Omit<TAuditLogs, "updatedAt">;

export type TAuditLogEventCountQuery = {
  orgId: string;
  eventTypes: EventType[];
  startDate: string;
  endDate: string;
};

export type TProjectAuditLogEventCountQuery = TAuditLogEventCountQuery & { projectId: string };

// Counts over stored audit logs for Insights and audit reports. No permission or plan check: the caller has made it.
// Reads ClickHouse when audit logs are stored there, else Postgres.
export type TAuditLogAnalyticsService = {
  // True when ClickHouse is configured, which the org-wide counts read even when audit logs are not stored there.
  // Callers check this first and word their own refusal; a caller that also needs ClickHouse audit log storage
  // enabled checks that itself.
  supportsOrgWideCounts(): boolean;
  countProjectEventsByDateAndActor(
    query: TProjectAuditLogEventCountQuery
  ): Promise<{ date: string; actor: string; actorMetadata: unknown; count: number }[]>;
  countProjectEventsByAuthMethod(
    query: TProjectAuditLogEventCountQuery
  ): Promise<{ actor: string; actorMetadata: unknown; count: number }[]>;
  // Per UTC day. Throws RuleViolationError when supportsOrgWideCounts() is false.
  countOrgEventsByDate(query: TAuditLogEventCountQuery): Promise<{ date: string; count: number }[]>;
  // Machine identity events per auth method. Throws RuleViolationError when supportsOrgWideCounts() is false.
  countOrgIdentityEventsByAuthMethod(
    query: TAuditLogEventCountQuery
  ): Promise<{ authMethod: IdentityAuthMethod; count: number }[]>;
  // Newest first.
  listProjectEvents(query: TProjectAuditLogEventCountQuery & { limit: number }): Promise<TAuditLogView[]>;
};

// The audit log settings that apply to one org, or to one of its projects.
export type TAuditRecordingSettings = {
  readonly shouldUseNewPrivilegeSystem: boolean;
  isEventClassEnabled(eventClass: AuditLogEventClass): boolean;
  isEventEnabled(eventType: string): boolean;
};

// For code that records audit logs.
export type TAuditRecordingSettingsService = {
  // Null when the settings can't be read: the caller decides what to record without them.
  getEffectiveSettings(orgId: string, projectId?: string | null): Promise<TAuditRecordingSettings | null>;
  // Drops the org's cached settings, which carry its privilege system. Never throws.
  invalidateOrgSettings(orgId: string): Promise<void>;
};
