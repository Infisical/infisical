import type { TelemetryEventType } from "@app/lib/telemetry/telemetry-event-type";

export type TCmekCreatedEvent = {
  event: TelemetryEventType.CmekCreated;
  properties: {
    keyId: string;
    projectId: string;
    encryptionAlgorithm: string;
    keyUsage: string;
  };
};

export type TCmekEncryptEvent = {
  event: TelemetryEventType.CmekEncrypt;
  properties: {
    keyId: string;
    projectId: string;
  };
};

export type TCmekDecryptEvent = {
  event: TelemetryEventType.CmekDecrypt;
  properties: {
    keyId: string;
    projectId: string;
  };
};

export type TKmipClientCreatedEvent = {
  event: TelemetryEventType.KmipClientCreated;
  properties: {
    clientId: string;
    projectId: string;
  };
};

export type TKmipClientUpdatedEvent = {
  event: TelemetryEventType.KmipClientUpdated;
  properties: {
    clientId: string;
    projectId: string;
  };
};

export type TKmipClientDeletedEvent = {
  event: TelemetryEventType.KmipClientDeleted;
  properties: {
    clientId: string;
    projectId: string;
  };
};

export type TKmipOperationEvent = {
  event: TelemetryEventType.KmipOperation;
  properties: {
    operationType: string;
    projectId: string;
  };
};

export type TKmsTelemetryEvent =
  | TCmekCreatedEvent
  | TCmekEncryptEvent
  | TCmekDecryptEvent
  | TKmipClientCreatedEvent
  | TKmipClientUpdatedEvent
  | TKmipClientDeletedEvent
  | TKmipOperationEvent;
