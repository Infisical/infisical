import type { TelemetryEventType } from "@app/lib/telemetry/telemetry-event-type";

import type { TTelemetryPamSessionEndReason } from "./shared";

export type TPamAccountTemplateEvent = {
  event:
    | TelemetryEventType.PamAccountTemplateCreated
    | TelemetryEventType.PamAccountTemplateUpdated
    | TelemetryEventType.PamAccountTemplateDeleted;
  properties: {
    accountType: string;
    orgId: string;
  };
};

export type TPamFolderEvent = {
  event:
    | TelemetryEventType.PamFolderCreated
    | TelemetryEventType.PamFolderUpdated
    | TelemetryEventType.PamFolderDeleted;
  properties: {
    orgId: string;
  };
};

export type TPamAccountEvent = {
  event:
    | TelemetryEventType.PamAccountCreated
    | TelemetryEventType.PamAccountUpdated
    | TelemetryEventType.PamAccountDeleted;
  properties: {
    accountType: string;
    orgId: string;
  };
};

export type TPamDiscoveryEvent = {
  event:
    | TelemetryEventType.PamDiscoverySourceCreated
    | TelemetryEventType.PamDiscoverySourceUpdated
    | TelemetryEventType.PamDiscoverySourceDeleted
    | TelemetryEventType.PamDiscoveryScanTriggered;
  properties: {
    discoveryType: string;
    orgId: string;
  };
};

export type TPamDiscoveredAccountsImportedEvent = {
  event: TelemetryEventType.PamDiscoveredAccountsImported;
  properties: {
    orgId: string;
    importedCount: number;
  };
};

export type TPamAccountAccessedEvent = {
  event: TelemetryEventType.PamAccountAccessed;
  properties: {
    accountType: string;
    orgId: string;
    duration: number;
    accessMethod: string;
  };
};

export type TPamSessionStartedEvent = {
  event: TelemetryEventType.PamSessionStarted;
  properties: {
    accountType: string;
    orgId: string;
  };
};

export type TPamSessionEndedEvent = {
  event: TelemetryEventType.PamSessionEnded;
  properties: {
    accountType: string;
    orgId: string;
    durationMs?: number;
    endReason: TTelemetryPamSessionEndReason;
    accessMethod: string;
  };
};

export type TPamSessionTerminatedEvent = {
  event: TelemetryEventType.PamSessionTerminated;
  properties: {
    accountType: string;
    orgId: string;
  };
};

export type TPamProductMemberEvent = {
  event:
    | TelemetryEventType.PamProductMemberAdded
    | TelemetryEventType.PamProductMemberUpdated
    | TelemetryEventType.PamProductMemberRemoved;
  properties: {
    orgId: string;
  };
};

export type TPamFolderMemberEvent = {
  event:
    | TelemetryEventType.PamFolderMemberAdded
    | TelemetryEventType.PamFolderMemberUpdated
    | TelemetryEventType.PamFolderMemberRemoved;
  properties: {
    orgId: string;
  };
};

export type TPamAccountMemberEvent = {
  event:
    | TelemetryEventType.PamAccountMemberAdded
    | TelemetryEventType.PamAccountMemberUpdated
    | TelemetryEventType.PamAccountMemberRemoved;
  properties: {
    orgId: string;
  };
};

export type TPamAccountRotationConfiguredEvent = {
  event: TelemetryEventType.PamAccountRotationConfigured;
  properties: {
    accountType: string;
    orgId: string;
    hasRotationAccount: boolean;
    scheduledRotationEnabled: boolean;
  };
};

export type TPamAccountRotatedEvent = {
  event: TelemetryEventType.PamAccountRotated;
  properties: {
    accountType: string;
    orgId: string;
  };
};

export type TPamAccessRequestCreatedEvent = {
  event: TelemetryEventType.PamAccessRequestCreated;
  properties: {
    accountType: string;
    orgId: string;
    source?: "slack";
  };
};

export type TPamAccessRequestReviewedEvent = {
  event: TelemetryEventType.PamAccessRequestReviewed;
  properties: {
    orgId: string;
    status: string;
  };
};

export type TPamAccessRequestBrokeGlassEvent = {
  event: TelemetryEventType.PamAccessRequestBrokeGlass;
  properties: {
    orgId: string;
    accountType: string;
  };
};

export type TPamAccessGrantRevokedEvent = {
  event: TelemetryEventType.PamAccessGrantRevoked;
  properties: {
    orgId: string;
  };
};

export type TPamTelemetryEvent =
  | TPamAccountTemplateEvent
  | TPamFolderEvent
  | TPamAccountEvent
  | TPamDiscoveryEvent
  | TPamDiscoveredAccountsImportedEvent
  | TPamAccountAccessedEvent
  | TPamSessionStartedEvent
  | TPamSessionEndedEvent
  | TPamSessionTerminatedEvent
  | TPamProductMemberEvent
  | TPamFolderMemberEvent
  | TPamAccountMemberEvent
  | TPamAccountRotationConfiguredEvent
  | TPamAccountRotatedEvent
  | TPamAccessRequestCreatedEvent
  | TPamAccessRequestReviewedEvent
  | TPamAccessRequestBrokeGlassEvent
  | TPamAccessGrantRevokedEvent;
