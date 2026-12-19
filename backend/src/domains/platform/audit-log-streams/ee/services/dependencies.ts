import type { TAuditLogs } from "@app/db/schemas";
import type { TReadOptions } from "@app/domains/lib/data-access";
import type { TStoreLocks } from "@app/domains/lib/transactions";

import type { TStreamEventPayload } from "../../ce/services/dependencies";
import type { AuditLogStream, LogProvider, StreamMode } from "../models/audit-log-stream";
import type { StreamDelivery, TLogStreamBatchLimit } from "../models/stream-delivery";
import type { TStreamFiltersRecord } from "../models/stream-filters";

export type { TLogStreamBatchLimit } from "../models/stream-delivery";

export type TAuditLogStorageBackend = "postgres" | "clickhouse";

// Where stored audit logs go: Postgres or ClickHouse. Inserts are idempotent on id, so a retried batch is safe.
export type TAuditLogWriter = {
  readonly backend: TAuditLogStorageBackend;
  insertBatch(rows: TAuditLogs[]): Promise<void>;
};

export type TAuditLogStore = {
  insertBatch(rows: TAuditLogs[]): Promise<void>;
};

export type TAuditLogStores = {
  auditLogStore: TAuditLogStore;
  locks: TStoreLocks;
};

// What another domain hands ingestion to receive every stored batch, such as the log streams. A failure leaves the
// batch in the buffer, so the next drain stores and delivers it again: deliver must be idempotent on the log id.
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
export type TAuditLogStreamChange = {
  encryptedCredentials: Buffer;
  streamMode?: StreamMode;
  filters?: TStreamFiltersRecord | null;
};

export type TAuditLogStreamStore = {
  insert(stream: AuditLogStream): Promise<AuditLogStream>;
  // Null when the stream is gone.
  update(id: string, change: TAuditLogStreamChange): Promise<AuditLogStream | null>;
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
