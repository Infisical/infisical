import type { TelemetryEventType } from "@app/lib/telemetry/telemetry-event-type";

import type { TTelemetryResourceAuthMethod } from "./shared";

export type TGatewayCertExchangedEvent = {
  event: TelemetryEventType.GatewayCertExchanged;
  properties: {
    certificateSerialNumber: string;
    identityId: string;
    orgId?: string;
  };
};

export type TResourceAuthMethodEvent = {
  event: TelemetryEventType.ResourceAuthMethodLogin | TelemetryEventType.ResourceAuthMethodUpdated;
  properties: {
    resourceType: "gateway";
    resourceId: string;
    orgId: string;
    method: TTelemetryResourceAuthMethod;
  };
};

export type TGatewayTelemetryEvent = TGatewayCertExchangedEvent | TResourceAuthMethodEvent;
