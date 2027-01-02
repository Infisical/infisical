import type { TelemetryEventType } from "@app/lib/telemetry/telemetry-event-type";

import type { TTelemetryAppConnection } from "./shared";

export type TAppConnectionCreatedEvent = {
  event: TelemetryEventType.AppConnectionCreated;
  properties: {
    appConnectionId: string;
    app: TTelemetryAppConnection;
    method: string;
  };
};

export type TAppConnectionDeletedEvent = {
  event: TelemetryEventType.AppConnectionDeleted;
  properties: {
    appConnectionId: string;
    app: TTelemetryAppConnection;
  };
};

export type TAppConnectionUpdatedEvent = {
  event: TelemetryEventType.AppConnectionUpdated;
  properties: {
    appConnectionId: string;
    app: TTelemetryAppConnection;
  };
};

export type TAppConnectionTelemetryEvent =
  | TAppConnectionCreatedEvent
  | TAppConnectionDeletedEvent
  | TAppConnectionUpdatedEvent;
