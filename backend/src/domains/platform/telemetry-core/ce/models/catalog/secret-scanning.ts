import type { TelemetryEventType } from "@app/lib/telemetry/telemetry-event-type";

import type {
  TTelemetrySecretScanningDataSource,
  TTelemetrySecretScanningFindingStatus,
  TTelemetrySecretScanningScanType
} from "./shared";

export type TSecretScannerEvent = {
  event: TelemetryEventType.SecretScannerFull | TelemetryEventType.SecretScannerPush;
  properties: {
    numberOfRisks: number;
  };
};

export type TSecretScanningDataSourceCreatedEvent = {
  event: TelemetryEventType.SecretScanningDataSourceCreated;
  properties: {
    dataSourceId: string;
    projectId: string;
    type: TTelemetrySecretScanningDataSource;
  };
};

export type TSecretScanningResourcesAddedEvent = {
  event: TelemetryEventType.SecretScanningResourcesAdded;
  properties: {
    type: TTelemetrySecretScanningDataSource;
    resourceCount: number;
    // "discovery" is the automatic add when discovery is turned on for a data source
    source: "manual" | "all" | "discovery";
  };
};

export type TSecretScanningScanCompletedEvent = {
  event: TelemetryEventType.SecretScanningScanCompleted;
  properties: {
    type: TTelemetrySecretScanningDataSource;
    scanType: TTelemetrySecretScanningScanType;
    // findings this scan detected for the first time; ones an earlier scan found are not counted again
    findingCount: number;
  };
};

export type TSecretScanningFindingClosedEvent = {
  event: TelemetryEventType.SecretScanningFindingClosed;
  properties: {
    // how it was closed out: resolved, false-positive or ignore
    status: TTelemetrySecretScanningFindingStatus;
  };
};

export type TSecretScanningTelemetryEvent =
  | TSecretScannerEvent
  | TSecretScanningDataSourceCreatedEvent
  | TSecretScanningResourcesAddedEvent
  | TSecretScanningScanCompletedEvent
  | TSecretScanningFindingClosedEvent;
