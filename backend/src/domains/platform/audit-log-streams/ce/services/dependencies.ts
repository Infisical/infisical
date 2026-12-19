import type { TActorContext } from "@app/domains/lib/actor-context";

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

// For producers that send events straight to streams (PAM session activity).
export type TStreamEventService = {
  // The org's streams that receive session activity, read from the primary so a stream just turned on is seen.
  listActivityTargets(orgId: string): Promise<TStreamActivityTarget[]>;
  // Queues each payload for its stream. Idempotent on (stream, payload id).
  enqueueStreamEvents(rows: TStreamEventRow[]): Promise<void>;
};
