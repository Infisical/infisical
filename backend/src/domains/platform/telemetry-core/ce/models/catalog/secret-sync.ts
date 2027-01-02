import type { TelemetryEventType } from "@app/lib/telemetry/telemetry-event-type";

export type TSecretSyncCreatedEvent = {
  event: TelemetryEventType.SecretSyncCreated;
  properties: {
    syncDestination: string;
    syncId: string;
    orgId: string;
    projectId: string;
    environment: string;
    secretPath: string;
    isAutoSyncEnabled: boolean;
  };
};

export type TSecretSyncUpdatedEvent = {
  event: TelemetryEventType.SecretSyncUpdated;
  properties: {
    syncDestination: string;
    syncId: string;
    orgId: string;
    projectId: string;
    environment: string;
    secretPath: string;
    isAutoSyncEnabled: boolean;
  };
};

export type TSecretSyncDeletedEvent = {
  event: TelemetryEventType.SecretSyncDeleted;
  properties: {
    syncDestination: string;
    syncId: string;
    orgId: string;
    projectId: string;
    environment: string;
    secretPath: string;
    removeSecrets: boolean;
  };
};

export type TSecretSyncFailedEvent = {
  event: TelemetryEventType.SecretSyncFailed;
  properties: {
    syncId: string;
    syncDestination: string;
    projectId: string;
  };
};

export type TSecretSyncTelemetryEvent =
  | TSecretSyncCreatedEvent
  | TSecretSyncUpdatedEvent
  | TSecretSyncDeletedEvent
  | TSecretSyncFailedEvent;
