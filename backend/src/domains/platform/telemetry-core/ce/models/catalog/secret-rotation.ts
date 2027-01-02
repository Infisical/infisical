import type { TelemetryEventType } from "@app/lib/telemetry/telemetry-event-type";

import type { TTelemetrySecretRotation } from "./shared";

export type TSecretRotationV2CreatedEvent = {
  event: TelemetryEventType.SecretRotationV2Created;
  properties: {
    rotationId: string;
    type: TTelemetrySecretRotation;
    projectId: string;
    environment: string;
    secretPath: string;
  };
};

export type TSecretRotationV2UpdatedEvent = {
  event: TelemetryEventType.SecretRotationV2Updated;
  properties: {
    rotationId: string;
    type: TTelemetrySecretRotation;
    orgId: string;
    projectId: string;
    environment: string;
    secretPath: string;
  };
};

export type TSecretRotationV2DeletedEvent = {
  event: TelemetryEventType.SecretRotationV2Deleted;
  properties: {
    rotationId: string;
    type: TTelemetrySecretRotation;
    projectId: string;
    environment: string;
    secretPath: string;
  };
};

export type TSecretRotationV2ExecutedEvent = {
  event: TelemetryEventType.SecretRotationV2Executed;
  properties: {
    rotationId: string;
    type: TTelemetrySecretRotation;
    projectId: string;
    environment: string;
    secretPath: string;
    durationMs?: number;
  };
};

export type TSecretRotationV2FailedEvent = {
  event: TelemetryEventType.SecretRotationV2Failed;
  properties: {
    rotationId: string;
    type: TTelemetrySecretRotation;
    projectId: string;
  };
};

export type TSecretRotationTelemetryEvent =
  | TSecretRotationV2CreatedEvent
  | TSecretRotationV2UpdatedEvent
  | TSecretRotationV2DeletedEvent
  | TSecretRotationV2ExecutedEvent
  | TSecretRotationV2FailedEvent;
