import type { AggregationRange } from "../models/aggregation-range";
import type { AggregationShard } from "../models/aggregation-shard";
import type { HubSpotSignupMethod } from "../models/catalog";
import type { TBufferedTelemetryEvent } from "../models/event-aggregate";

// Organizations EE. The root org's verified domains, lowercased.
export type TEmailDomainService = {
  listVerifiedDomains(orgId: string): Promise<string[]>;
};

// The org of the request being served, if there is one.
export type TCurrentOrgName = () => string | undefined;

export type TCapturedEvent = {
  event: string;
  distinctId: string;
  properties: Record<string, unknown>;
  organizationId?: string;
  // Repeats of an event with the same id and day are dropped.
  uuid?: string;
  timestamp?: Date;
};

export type TOrgGroupProperties = { organizationId: string; properties: Record<string, unknown> };

export type TProductAnalyticsClient = {
  capture(event: TCapturedEvent): void;
  identify(person: { distinctId: string; properties: Record<string, unknown> }): void;
  setGroupProperties(group: TOrgGroupProperties & { distinctId?: string }): void;
  // Rejects when the batch it sends is refused. A batch the client already sent on its own is only reported to onError.
  flush(): Promise<void>;
  // Returns a function that stops listening.
  onError(listener: (error: unknown) => void): () => void;
  // Whether the error is a refusal that sending the same events again can't fix.
  isPermanentRefusal(error: unknown): boolean;
  shutdown(): Promise<void>;
};

export type TProductAnalyticsClientFactory = {
  // For live events, identify calls and group properties: sends in the background.
  createShared(): TProductAnalyticsClient;
  // Holds one whole range. Never shared, so every error it reports belongs to that range.
  createForRange(): TProductAnalyticsClient;
  // Sends only on flush(), for batches of at most maxBatchSize.
  createForGroupBatches(maxBatchSize: number): TProductAnalyticsClient;
  // Sends each event as soon as it is captured.
  createImmediate(): TProductAnalyticsClient;
};

export type TStreamPage = { payloads: (string | undefined)[]; lastId: string | null };

// The Redis streams aggregated events wait in, one per shard.
export type TAggregatedEventBuffer = {
  append(shard: AggregationShard, event: TBufferedTelemetryEvent): Promise<void>;
  readPage(
    shard: AggregationShard,
    input: { afterId: string | null; endId: string | null; limit: number }
  ): Promise<TStreamPage>;
  trimThrough(range: AggregationRange): Promise<void>;
  // Returns how many entries were dropped.
  dropAppendedBefore(shard: AggregationShard, before: Date): Promise<number>;
  countEntries(shard: AggregationShard): Promise<number>;
  // Keeps the shard alive until the next run; one that no run visits expires.
  refreshExpiry(shard: AggregationShard): Promise<void>;
  // The range a run started publishing and hasn't finished. Read from the primary.
  findUnfinishedRange(shard: AggregationShard): Promise<AggregationRange | null>;
  markPublishing(range: AggregationRange): Promise<void>;
  // Only if it is still this range: a run that outlived its window may find a later run's range recorded.
  clearPublishing(range: AggregationRange): Promise<void>;
  // Returns how many runs have been refused so far, this one included.
  countRefusedRun(shard: AggregationShard): Promise<number>;
  clearRefusedRuns(shard: AggregationShard): Promise<void>;
};

// Each claim is true for the first caller within its window.
export type TTelemetryDedupCache = {
  claimEvent(dedup: { key: string; ttlSeconds: number }): Promise<boolean>;
  claimUserIdentify(distinctId: string): Promise<boolean>;
  claimIdentityIdentify(input: { identityId: string; authMethod?: string }): Promise<boolean>;
  claimGroupRefresh(orgId: string): Promise<boolean>;
};

export type TSecretActivityCache = {
  add(numberOfSecrets: number): Promise<void>;
  read(): Promise<{ secretsProcessed: number; operations: number }>;
  reset(): Promise<void>;
};

export type TAggregationDropReason = "retention" | "unparseable" | "rejected";

export type TProductAnalyticsMetrics = {
  // False when nothing exports the metrics, so a reading that costs a round trip can be skipped.
  isExported(): boolean;
  recordPublished(input: { eventType: string; count: number }): void;
  recordDropped(input: { eventType: string; reason: TAggregationDropReason; count: number }): void;
  recordBacklog(input: { eventType: string; backlog: number }): void;
};

export type TLoopsSignUp = { email: string; firstName?: string; lastName?: string };

export type TLoopsClient = { sendSignUp(signUp: TLoopsSignUp): Promise<void> };

export type THubSpotSignUp = TLoopsSignUp & { signupMethod: HubSpotSignupMethod; hubspotUtk?: string };

export type THubSpotClient = { submitSignUp(signUp: THubSpotSignUp): Promise<void> };
