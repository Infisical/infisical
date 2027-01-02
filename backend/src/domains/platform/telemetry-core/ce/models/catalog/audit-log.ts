import type { TelemetryEventType } from "@app/lib/telemetry/telemetry-event-type";

export type TAuditLogsViewedEvent = {
  event: TelemetryEventType.AuditLogsViewed;
  properties: {
    orgId: string;
    projectId?: string;
    resultCount: number;
    dateRangeStart?: string;
    dateRangeEnd?: string;
    // Only the non-sensitive actor type is included; the actor id is already
    // carried by the event's distinctId. Sending the full actor object would
    // export identity auth metadata (OIDC claims, AWS ARN/account) to PostHog.
    actorType?: string;
  };
};

export type TAuditLogStreamCreatedEvent = {
  event: TelemetryEventType.AuditLogStreamCreated;
  properties: {
    streamId: string;
    destinationType: string;
  };
};

export type TAuditLogStreamUpdatedEvent = {
  event: TelemetryEventType.AuditLogStreamUpdated;
  properties: {
    streamId: string;
    destinationType: string;
  };
};

export type TAuditLogStreamDeletedEvent = {
  event: TelemetryEventType.AuditLogStreamDeleted;
  properties: {
    streamId: string;
    destinationType: string;
  };
};

export type TAuditLogTelemetryEvent =
  | TAuditLogsViewedEvent
  | TAuditLogStreamCreatedEvent
  | TAuditLogStreamUpdatedEvent
  | TAuditLogStreamDeletedEvent;
