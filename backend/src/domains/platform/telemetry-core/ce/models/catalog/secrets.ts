import type { TelemetryEventType } from "@app/lib/telemetry/telemetry-event-type";

import type { TTelemetrySecretSharingAccessType } from "./shared";

export type TSecretModifiedEvent = {
  event:
    | TelemetryEventType.SecretPush
    | TelemetryEventType.SecretRotated
    | TelemetryEventType.SecretPulled
    | TelemetryEventType.SecretCreated
    | TelemetryEventType.SecretUpdated
    | TelemetryEventType.SecretDeleted;
  properties: {
    numberOfSecrets: number;
    environment: string;
    projectId: string;
    secretPath: string;
    channel?: string;
    userAgent?: string;
    actorType?: string;
  };
};

export type TIntegrationCreatedEvent = {
  event: TelemetryEventType.IntegrationCreated;
  properties: {
    projectId: string;
    integrationId: string;
    integration: string;
    environment: string;
    secretPath: string;
    url?: string;
    app?: string;
    appId?: string;
    targetEnvironment?: string;
    targetEnvironmentId?: string;
    targetService?: string;
    targetServiceId?: string;
    path?: string;
    region?: string;
  };
};

export type TIntegrationSyncedEvent = {
  event: TelemetryEventType.IntegrationSynced;
  properties: {
    projectId: string;
    integrationId: string;
    integration: string;
    environment: string;
    secretPath: string;
    isManualSync: boolean;
    url?: string;
    app?: string;
    appId?: string;
    targetEnvironment?: string;
    targetEnvironmentId?: string;
    targetService?: string;
    targetServiceId?: string;
    path?: string;
    region?: string;
  };
};

export type TIntegrationDeletedEvent = {
  event: TelemetryEventType.IntegrationDeleted;
  properties: {
    projectId: string;
    integrationId: string;
    integration: string;
    environment: string;
    secretPath: string;
    url?: string;
    app?: string;
    appId?: string;
    targetEnvironment?: string;
    targetEnvironmentId?: string;
    targetService?: string;
    targetServiceId?: string;
    path?: string;
    region?: string;
  };
};

export type TSecretRequestCreatedEvent = {
  event: TelemetryEventType.SecretRequestCreated;
  properties: {
    organizationId: string;
    secretRequestName?: string;
  };
};

export type TSecretRequestDeletedEvent = {
  event: TelemetryEventType.SecretRequestDeleted;
  properties: {
    organizationId: string;
  };
};

export type TSecretFolderCreatedEvent = {
  event: TelemetryEventType.SecretFolderCreated;
  properties: {
    projectId: string;
    environment: string;
    folderPath?: string;
    folderId?: string;
    folderName?: string;
  };
};

export type TSecretImportCreatedEvent = {
  event: TelemetryEventType.SecretImportCreated;
  properties: {
    projectId: string;
    importFromEnvironment: string;
    importFromSecretPath: string;
    importToEnvironment: string;
    importToSecretPath: string;
  };
};

export type TSecretSharedEvent = {
  event: TelemetryEventType.SecretShared;
  properties: {
    accessType: TTelemetrySecretSharingAccessType;
    expiresAt: string;
    hasPassword: boolean;
  };
};

export type TSharedSecretViewedEvent = {
  event: TelemetryEventType.SharedSecretViewed;
  properties: {
    accessType: TTelemetrySecretSharingAccessType;
  };
};

export type TSharedSecretLinkOpenedEvent = {
  event: TelemetryEventType.SharedSecretLinkOpened;
  properties: {
    accessType: TTelemetrySecretSharingAccessType;
    expiresAt: string;
    hasPassword: boolean;
  };
};

export type TSecretRevertPerformedEvent = {
  event: TelemetryEventType.SecretRevertPerformed;
  properties: {
    projectId: string;
    commitId: string;
    changesReverted?: number;
  };
};

export type TSecretRollbackPerformedEvent = {
  event: TelemetryEventType.SecretRollbackPerformed;
  properties: {
    projectId: string;
    environment: string;
    commitId: string;
    deepRollback: boolean;
    totalChanges: number;
  };
};

export type TSecretReminderCreatedEvent = {
  event: TelemetryEventType.SecretReminderCreated;
  properties: {
    secretId: string;
    reminderRepeatDays?: number | null;
    hasNote: boolean;
    isOneTime: boolean;
  };
};

export type TDynamicSecretCreatedEvent = {
  event: TelemetryEventType.DynamicSecretCreated;
  properties: {
    provider: string;
    projectId: string;
    environment: string;
    secretPath: string;
    defaultTTL: string;
    maxTTL?: string | null;
    hasGateway: boolean;
  };
};

export type TDynamicSecretDeletedEvent = {
  event: TelemetryEventType.DynamicSecretDeleted;
  properties: {
    provider: string;
    projectId: string;
    environment: string;
    secretPath: string;
    isForced: boolean;
  };
};

export type TDynamicSecretLeaseCreatedEvent = {
  event: TelemetryEventType.DynamicSecretLeaseCreated;
  properties: {
    provider: string;
    projectId: string;
    environment: string;
    secretPath: string;
    dynamicSecretId: string;
    ttl: string;
  };
};

export type TDynamicSecretLeaseRenewedEvent = {
  event: TelemetryEventType.DynamicSecretLeaseRenewed;
  properties: {
    provider: string;
    projectId: string;
    environment: string;
    secretPath: string;
    dynamicSecretId: string;
    ttl: string;
  };
};

export type THoneyTokenCreatedEvent = {
  event: TelemetryEventType.HoneyTokenCreated;
  properties: {
    honeyTokenId: string;
    type: string;
    managedBy: string;
    projectId: string;
    environment: string;
    secretPath: string;
  };
};

export type THoneyTokenUpdatedEvent = {
  event: TelemetryEventType.HoneyTokenUpdated;
  properties: {
    honeyTokenId: string;
    type: string;
    projectId: string;
  };
};

export type THoneyTokenRevokedEvent = {
  event: TelemetryEventType.HoneyTokenRevoked;
  properties: {
    honeyTokenId: string;
    type: string;
    projectId: string;
  };
};

export type THoneyTokenDeletedEvent = {
  event: TelemetryEventType.HoneyTokenDeleted;
  properties: {
    honeyTokenId: string;
    type: string;
    projectId: string;
  };
};

export type THoneyTokenResetEvent = {
  event: TelemetryEventType.HoneyTokenReset;
  properties: {
    honeyTokenId: string;
    type: string;
    projectId: string;
  };
};

export type THoneyTokenTriggeredEvent = {
  event: TelemetryEventType.HoneyTokenTriggered;
  properties: {
    type: string;
    managedBy: string;
  };
};

export type TSecretTagCreatedEvent = {
  event: TelemetryEventType.SecretTagCreated;
  properties: {
    projectId: string;
    tagId: string;
  };
};

export type TSecretTagUpdatedEvent = {
  event: TelemetryEventType.SecretTagUpdated;
  properties: {
    projectId: string;
    tagId: string;
  };
};

export type TSecretTagDeletedEvent = {
  event: TelemetryEventType.SecretTagDeleted;
  properties: {
    projectId: string;
    tagId: string;
  };
};

export type TSecretValidationRuleCreatedEvent = {
  event: TelemetryEventType.SecretValidationRuleCreated;
  properties: {
    ruleId: string;
    projectId: string;
    type: string;
  };
};

export type TSecretValidationRuleUpdatedEvent = {
  event: TelemetryEventType.SecretValidationRuleUpdated;
  properties: {
    ruleId: string;
    projectId: string;
    type: string;
  };
};

export type TSecretValidationRuleDeletedEvent = {
  event: TelemetryEventType.SecretValidationRuleDeleted;
  properties: {
    ruleId: string;
    projectId: string;
    type: string;
  };
};

export type TSecretFolderUpdatedEvent = {
  event: TelemetryEventType.SecretFolderUpdated;
  properties: {
    projectId: string;
    environment: string;
    folderId: string;
  };
};

export type TSecretFolderDeletedEvent = {
  event: TelemetryEventType.SecretFolderDeleted;
  properties: {
    projectId: string;
    environment: string;
    folderId: string;
  };
};

export type TSecretImportUpdatedEvent = {
  event: TelemetryEventType.SecretImportUpdated;
  properties: {
    projectId: string;
    importId: string;
  };
};

export type TSecretImportDeletedEvent = {
  event: TelemetryEventType.SecretImportDeleted;
  properties: {
    projectId: string;
    importId: string;
  };
};

export type TDynamicSecretUpdatedEvent = {
  event: TelemetryEventType.DynamicSecretUpdated;
  properties: {
    provider: string;
    projectId: string;
    environment: string;
    secretPath: string;
  };
};

export type TDynamicSecretLeaseRevokedEvent = {
  event: TelemetryEventType.DynamicSecretLeaseRevoked;
  properties: {
    provider: string;
    projectId: string;
    environment: string;
    secretPath: string;
    dynamicSecretId: string;
  };
};

export type TSecretsTelemetryEvent =
  | TSecretModifiedEvent
  | TIntegrationCreatedEvent
  | TIntegrationSyncedEvent
  | TIntegrationDeletedEvent
  | TSecretRequestCreatedEvent
  | TSecretRequestDeletedEvent
  | TSecretFolderCreatedEvent
  | TSecretImportCreatedEvent
  | TSecretSharedEvent
  | TSharedSecretViewedEvent
  | TSharedSecretLinkOpenedEvent
  | TSecretRevertPerformedEvent
  | TSecretRollbackPerformedEvent
  | TSecretReminderCreatedEvent
  | TDynamicSecretCreatedEvent
  | TDynamicSecretDeletedEvent
  | TDynamicSecretLeaseCreatedEvent
  | TDynamicSecretLeaseRenewedEvent
  | THoneyTokenCreatedEvent
  | THoneyTokenUpdatedEvent
  | THoneyTokenRevokedEvent
  | THoneyTokenDeletedEvent
  | THoneyTokenResetEvent
  | THoneyTokenTriggeredEvent
  | TSecretTagCreatedEvent
  | TSecretTagUpdatedEvent
  | TSecretTagDeletedEvent
  | TSecretValidationRuleCreatedEvent
  | TSecretValidationRuleUpdatedEvent
  | TSecretValidationRuleDeletedEvent
  | TSecretFolderUpdatedEvent
  | TSecretFolderDeletedEvent
  | TSecretImportUpdatedEvent
  | TSecretImportDeletedEvent
  | TDynamicSecretUpdatedEvent
  | TDynamicSecretLeaseRevokedEvent;
