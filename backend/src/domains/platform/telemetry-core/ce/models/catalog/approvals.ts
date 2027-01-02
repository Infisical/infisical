import type { TelemetryEventType } from "@app/lib/telemetry/telemetry-event-type";

import type { TTelemetryEnforcementLevel } from "./shared";

export type TSecretApprovalPolicyCreatedEvent = {
  event: TelemetryEventType.SecretApprovalPolicyCreated;
  properties: {
    policyId: string;
    projectId: string;
    environments: string[];
    secretPath: string;
    approvals: number;
    enforcementLevel: TTelemetryEnforcementLevel;
    enforceOnSecretImports?: boolean;
  };
};

export type TSecretApprovalPolicyDeletedEvent = {
  event: TelemetryEventType.SecretApprovalPolicyDeleted;
  properties: {
    policyId: string;
    projectId: string;
  };
};

export type TSecretApprovalRequestSubmittedEvent = {
  event: TelemetryEventType.SecretApprovalRequestSubmitted;
  properties: {
    requestId: string;
    policyId: string;
    projectId: string;
    environment: string;
    secretPath: string;
    numberOfCommits: number;
    actorType: string;
  };
};

export type TSecretApprovalRequestReviewedEvent = {
  event: TelemetryEventType.SecretApprovalRequestReviewed;
  properties: {
    requestId: string;
    projectId: string;
    reviewStatus: string;
  };
};

export type TSecretApprovalRequestStatusChangedEvent = {
  event: TelemetryEventType.SecretApprovalRequestStatusChanged;
  properties: {
    requestId: string;
    projectId: string;
    status: string;
  };
};

export type TSecretApprovalRequestMergedEvent = {
  event: TelemetryEventType.SecretApprovalRequestMerged;
  properties: {
    requestId: string;
    projectId: string;
    requestSlug: string;
    timeToMergeSeconds?: number;
  };
};

export type TSecretApprovalRequestAutoApprovalSubmittedEvent = {
  event: TelemetryEventType.SecretApprovalRequestAutoApprovalSubmitted;
  properties: {
    requestId: string;
    projectId: string;
    isApproved: boolean;
    numberOfInputs: number;
  };
};

export type TAccessApprovalPolicyCreatedEvent = {
  event: TelemetryEventType.AccessApprovalPolicyCreated;
  properties: {
    policyId: string;
    projectId: string;
    environments: string[];
    secretPath: string;
    approvals: number;
    enforcementLevel: TTelemetryEnforcementLevel;
  };
};

export type TAccessApprovalPolicyDeletedEvent = {
  event: TelemetryEventType.AccessApprovalPolicyDeleted;
  properties: {
    policyId: string;
    projectId: string;
  };
};

export type TAccessApprovalRequestCreatedEvent = {
  event: TelemetryEventType.AccessApprovalRequestCreated;
  properties: {
    requestId: string;
    projectId: string;
    isTemporary: boolean;
    temporaryRange?: string;
  };
};

export type TAccessApprovalRequestReviewedEvent = {
  event: TelemetryEventType.AccessApprovalRequestReviewed;
  properties: {
    requestId: string;
    projectId: string;
    reviewStatus: string;
  };
};

export type TSecretApprovalPolicyUpdatedEvent = {
  event: TelemetryEventType.SecretApprovalPolicyUpdated;
  properties: {
    policyId: string;
    projectId?: string;
    enforceOnSecretImports?: boolean;
  };
};

export type TAccessApprovalPolicyUpdatedEvent = {
  event: TelemetryEventType.AccessApprovalPolicyUpdated;
  properties: {
    policyId: string;
    projectId?: string;
  };
};

export type TApprovalsTelemetryEvent =
  | TSecretApprovalPolicyCreatedEvent
  | TSecretApprovalPolicyDeletedEvent
  | TSecretApprovalRequestSubmittedEvent
  | TSecretApprovalRequestReviewedEvent
  | TSecretApprovalRequestStatusChangedEvent
  | TSecretApprovalRequestMergedEvent
  | TSecretApprovalRequestAutoApprovalSubmittedEvent
  | TAccessApprovalPolicyCreatedEvent
  | TAccessApprovalPolicyDeletedEvent
  | TAccessApprovalRequestCreatedEvent
  | TAccessApprovalRequestReviewedEvent
  | TSecretApprovalPolicyUpdatedEvent
  | TAccessApprovalPolicyUpdatedEvent;
