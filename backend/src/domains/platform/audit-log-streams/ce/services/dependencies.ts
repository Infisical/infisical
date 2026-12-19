import type { IdentityAuthMethod, TAuditLogs } from "@app/db/schemas";
import type { TActorContext } from "@app/domains/lib/actor-context";
import type { AuditLogEventClass, EventType } from "@app/domains/platform/audit-log/ce/module";

import type { TStreamEventPayload } from "../models/stream-event-payload";

export type { TStreamEventPayload } from "../models/stream-event-payload";

// One way an audit log's eventMetadata can match. Keys are code constants of the product that builds the scope,
// never request input: the stores inline them in SQL.
export type TMetadataMatcher =
  // The key's value is one of `values`, and none of `withoutKeys` is present.
  | { kind: "value"; key: string; values: string[]; withoutKeys?: string[] }
  // The key holds an array with one of `values`.
  | { kind: "list"; key: string; values: string[] }
  // The key holds an array of objects whose `field` is one of `values`.
  | { kind: "objectList"; key: string; field: string; values: string[] }
  | { kind: "caseInsensitiveValue"; key: string; value: string }
  | { kind: "caseInsensitiveObjectList"; key: string; field: string; value: string }
  // None of the keys is present.
  | { kind: "withoutKeys"; keys: string[] };

// Logs matching any of the matchers. An empty list matches nothing.
export type TMetadataScope = { anyOf: TMetadataMatcher[] };

// How a project type reads its own audit logs. Throws when the actor may not read the project's logs; returns the
// logs it may read, or null for all of them.
export type TProjectAuditLogView = {
  resolveScope(input: { actor: TActorContext; projectId: string }): Promise<TMetadataScope | null>;
};

// Turns a query parameter that names a product's record (a certificate) into the logs that mention it.
export type TAuditLogFilterResolver = {
  resolve(input: { orgId: string; projectId?: string; value: string }): Promise<TMetadataScope>;
};

export type TSessionActivityOption = { includeOutput: boolean };

// PAM session activity in streams. Audit decides when a change touches session activity; the policy decides who may
// make it and what a stream receives.
export type TAuditStreamActivityPolicy = {
  // Throws PermissionDeniedError for an actor who may not route session content.
  assertCanConfigure(actor: TActorContext): Promise<void>;
  isActivityEvent(payload: TStreamEventPayload): boolean;
  // What a stream with this option receives of an activity event, or null for nothing. Applied at delivery, with the
  // stream's current option, so turning activity off withholds what was already queued.
  prepareForDelivery(payload: TStreamEventPayload, option: TSessionActivityOption | null): TStreamEventPayload | null;
};

// provider is what the stream's flush job needs, so a producer hands it back with each row.
export type TStreamActivityTarget = { streamId: string; orgId: string; provider: string; includeOutput: boolean };

export type TStreamEventRow = { streamId: string; orgId: string; provider: string; payload: TStreamEventPayload };

// A stream's flush job payload. Old pods read the provider from it and skip a job without one, so only add optional
// fields.
export type TStreamFlushJob = { streamId: string; orgId: string; provider: string };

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
