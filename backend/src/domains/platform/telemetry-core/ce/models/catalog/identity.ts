import type { TelemetryEventType } from "@app/lib/telemetry/telemetry-event-type";

import type { TTelemetryIdentityAuthMethod } from "./shared";

export type TMachineIdentityCreatedEvent = {
  event: TelemetryEventType.MachineIdentityCreated;
  properties: {
    name: string;
    hasDeleteProtection: boolean;
    orgId: string;
    identityId: string;
  };
};

export type TMachineIdentityUpdatedEvent = {
  event: TelemetryEventType.MachineIdentityUpdated;
  properties: {
    identityId: string;
    orgId: string;
    name: string;
    hasDeleteProtection: boolean;
  };
};

export type TMachineIdentityDeletedEvent = {
  event: TelemetryEventType.MachineIdentityDeleted;
  properties: {
    identityId: string;
    orgId: string;
  };
};

export type TMachineIdentityLoginEvent = {
  event: TelemetryEventType.MachineIdentityLogin;
  properties: {
    identityId: string;
    orgId: string;
    authMethod: TTelemetryIdentityAuthMethod;
  };
};

export type TMachineIdentityAuthMethodEvent = {
  event:
    | TelemetryEventType.MachineIdentityAuthMethodAttached
    | TelemetryEventType.MachineIdentityAuthMethodUpdated
    | TelemetryEventType.MachineIdentityAuthMethodRevoked;
  properties: {
    identityId: string;
    orgId: string;
    authMethod: TTelemetryIdentityAuthMethod;
  };
};

export type TMachineIdentityClientSecretEvent = {
  event: TelemetryEventType.MachineIdentityClientSecretCreated | TelemetryEventType.MachineIdentityClientSecretRevoked;
  properties: {
    identityId: string;
    orgId: string;
  };
};

export type TMachineIdentityTokenEvent = {
  event: TelemetryEventType.MachineIdentityTokenCreated | TelemetryEventType.MachineIdentityTokenRevoked;
  properties: {
    identityId: string;
    orgId: string;
  };
};

export type TIdentityTelemetryEvent =
  | TMachineIdentityCreatedEvent
  | TMachineIdentityUpdatedEvent
  | TMachineIdentityDeletedEvent
  | TMachineIdentityLoginEvent
  | TMachineIdentityAuthMethodEvent
  | TMachineIdentityClientSecretEvent
  | TMachineIdentityTokenEvent;
