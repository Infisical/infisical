import type { TelemetryEventType } from "@app/lib/telemetry/telemetry-event-type";

import type { TTelemetryCertificateIssuanceOperation } from "./shared";

export type TSignCertificateEvent = {
  event: TelemetryEventType.SignCert;
  properties: {
    caId?: string;
    certificateTemplateId?: string;
    subscriberId?: string;
    commonName: string;
    userAgent?: string;
  };
};

export type TIssueCertificateEvent = {
  event: TelemetryEventType.IssueCert;
  properties: {
    caId?: string;
    certificateTemplateId?: string;
    subscriberId?: string;
    commonName?: string;
    userAgent?: string;
    orgId?: string;
    projectId?: string;
    profileId?: string;
    applicationId?: string;
    enrollmentType?: string;
    operation?: TTelemetryCertificateIssuanceOperation;
  };
};

export type TCertManagerMemberType = "user" | "group" | "identity";

export type TCaCreatedEvent = {
  event: TelemetryEventType.CaCreated;
  properties: {
    caType: string;
    caKeyAlgorithm?: string;
    orgId: string;
    projectId: string;
  };
};

export type TCaUpdatedEvent = {
  event: TelemetryEventType.CaUpdated;
  properties: {
    caType: string;
    orgId: string;
    projectId: string;
    status?: string;
  };
};

export type TCaDeletedEvent = {
  event: TelemetryEventType.CaDeleted;
  properties: {
    caType: string;
    orgId: string;
    projectId: string;
  };
};

export type TCaRenewedEvent = {
  event: TelemetryEventType.CaRenewed;
  properties: {
    caType: string;
    orgId: string;
    projectId: string;
  };
};

export type TCertificatePolicyCreatedEvent = {
  event: TelemetryEventType.CertificatePolicyCreated;
  properties: {
    orgId: string;
    projectId: string;
  };
};

export type TCertificatePolicyUpdatedEvent = {
  event: TelemetryEventType.CertificatePolicyUpdated;
  properties: {
    orgId: string;
    projectId: string;
  };
};

export type TCertificatePolicyDeletedEvent = {
  event: TelemetryEventType.CertificatePolicyDeleted;
  properties: {
    orgId: string;
    projectId: string;
  };
};

export type TCertificateProfileCreatedEvent = {
  event: TelemetryEventType.CertificateProfileCreated;
  properties: {
    orgId: string;
    projectId: string;
    issuerType: string;
  };
};

export type TCertificateProfileUpdatedEvent = {
  event: TelemetryEventType.CertificateProfileUpdated;
  properties: {
    orgId: string;
    projectId: string;
    profileId: string;
  };
};

export type TCertificateProfileDeletedEvent = {
  event: TelemetryEventType.CertificateProfileDeleted;
  properties: {
    orgId: string;
    projectId: string;
  };
};

export type TPkiApplicationCreatedEvent = {
  event: TelemetryEventType.PkiApplicationCreated;
  properties: {
    orgId: string;
    projectId: string;
    applicationId?: string;
  };
};

export type TPkiApplicationUpdatedEvent = {
  event: TelemetryEventType.PkiApplicationUpdated;
  properties: {
    orgId: string;
    projectId: string;
    applicationId?: string;
  };
};

export type TPkiApplicationDeletedEvent = {
  event: TelemetryEventType.PkiApplicationDeleted;
  properties: {
    orgId: string;
    projectId: string;
    applicationId?: string;
  };
};

export type TPkiApplicationMemberEvent = {
  event:
    | TelemetryEventType.PkiApplicationMemberAdded
    | TelemetryEventType.PkiApplicationMemberUpdated
    | TelemetryEventType.PkiApplicationMemberRemoved;
  properties: {
    orgId: string;
    projectId: string;
    applicationId: string;
    memberType: TCertManagerMemberType;
    role?: string;
  };
};

export type TPkiApplicationProfileEvent = {
  event: TelemetryEventType.PkiApplicationProfileAttached | TelemetryEventType.PkiApplicationProfileDetached;
  properties: {
    orgId: string;
    projectId: string;
    applicationId: string;
  };
};

export type TEnrollmentMethodConfiguredEvent = {
  event: TelemetryEventType.EnrollmentMethodConfigured;
  properties: {
    orgId: string;
    projectId: string;
    enrollmentMethod: string;
  };
};

export type TEnrollmentMethodRemovedEvent = {
  event: TelemetryEventType.EnrollmentMethodRemoved;
  properties: {
    orgId: string;
    projectId: string;
    enrollmentMethod: string;
  };
};

export type TCertificateRevokedEvent = {
  event: TelemetryEventType.CertificateRevoked;
  properties: {
    orgId: string;
    projectId: string;
    applicationId?: string;
    revocationReason?: string;
  };
};

export type TCertificateRenewedEvent = {
  event: TelemetryEventType.CertificateRenewed;
  properties: {
    orgId: string;
    projectId: string;
    applicationId?: string;
    profileId?: string;
  };
};

export type TCertificateAutoRenewalFailedEvent = {
  event: TelemetryEventType.CertificateAutoRenewalFailed;
  properties: {
    orgId: string;
    projectId: string;
    profileId?: string;
  };
};

export type TCertificateUpdatedEvent = {
  event: TelemetryEventType.CertificateUpdated;
  properties: {
    orgId: string;
    projectId: string;
    applicationId?: string;
    updatedField: "certificate" | "renewal-config";
  };
};

export type TCertificateDeletedEvent = {
  event: TelemetryEventType.CertificateDeleted;
  properties: {
    orgId: string;
    projectId: string;
    applicationId?: string;
  };
};

export type TCertificateExportedEvent = {
  event: TelemetryEventType.CertificateExported;
  properties: {
    orgId: string;
    projectId: string;
    format?: string;
  };
};

export type TCertManagerProjectExportedEvent = {
  event: TelemetryEventType.CertManagerProjectExported;
  properties: {
    orgId: string;
    sourceProjectId: string;
    destinationProjectId: string;
    numberOfCertificateAuthorities: number;
    numberOfCertificatePolicies: number;
    numberOfCertificateProfiles: number;
  };
};

export type TCertificateImportedEvent = {
  event: TelemetryEventType.CertificateImported;
  properties: {
    orgId: string;
    projectId: string;
    applicationId?: string;
  };
};

export type TCertificatePrivateKeyDownloadedEvent = {
  event: TelemetryEventType.CertificatePrivateKeyDownloaded;
  properties: {
    orgId: string;
    projectId: string;
  };
};

export type TCertificateRequestCreatedEvent = {
  event: TelemetryEventType.CertificateRequestCreated;
  properties: {
    orgId: string;
    projectId: string;
    applicationId?: string;
    profileId?: string;
  };
};

export type TPkiSyncCreatedEvent = {
  event: TelemetryEventType.PkiSyncCreated;
  properties: {
    orgId: string;
    projectId: string;
    destination: string;
    isAutoSyncEnabled?: boolean;
  };
};

export type TPkiSyncUpdatedEvent = {
  event: TelemetryEventType.PkiSyncUpdated;
  properties: {
    orgId: string;
    projectId: string;
    destination: string;
    isAutoSyncEnabled?: boolean;
  };
};

export type TPkiSyncDeletedEvent = {
  event: TelemetryEventType.PkiSyncDeleted;
  properties: {
    orgId: string;
    projectId: string;
    destination: string;
  };
};

export type TPkiSyncExecutedEvent = {
  event: TelemetryEventType.PkiSyncExecuted;
  properties: {
    orgId: string;
    projectId: string;
    destination: string;
    success: boolean;
  };
};

export enum PkiAlertScope {
  CertificateManager = "certificate-manager",
  Application = "application"
}

export type TPkiAlertCreatedEvent = {
  event: TelemetryEventType.PkiAlertCreated;
  properties: {
    orgId: string;
    projectId: string;
    applicationId?: string;
    alertScope: PkiAlertScope;
    alertType?: string;
  };
};

export type TPkiAlertUpdatedEvent = {
  event: TelemetryEventType.PkiAlertUpdated;
  properties: {
    orgId: string;
    projectId: string;
    applicationId?: string;
    alertScope: PkiAlertScope;
  };
};

export type TPkiAlertDeletedEvent = {
  event: TelemetryEventType.PkiAlertDeleted;
  properties: {
    orgId: string;
    projectId: string;
    applicationId?: string;
    alertScope: PkiAlertScope;
  };
};

export type TPkiApprovalPolicyCreatedEvent = {
  event: TelemetryEventType.PkiApprovalPolicyCreated;
  properties: {
    orgId: string;
    projectId: string;
    policyType: string;
  };
};

export type TPkiApprovalPolicyUpdatedEvent = {
  event: TelemetryEventType.PkiApprovalPolicyUpdated;
  properties: {
    orgId: string;
    projectId: string;
    policyType?: string;
  };
};

export type TPkiApprovalPolicyDeletedEvent = {
  event: TelemetryEventType.PkiApprovalPolicyDeleted;
  properties: {
    orgId: string;
    projectId: string;
    policyType?: string;
  };
};

export type TPkiApprovalRequestCreatedEvent = {
  event: TelemetryEventType.PkiApprovalRequestCreated;
  properties: {
    orgId: string;
    projectId: string;
    policyType?: string;
  };
};

export type TPkiApprovalRequestReviewedEvent = {
  event: TelemetryEventType.PkiApprovalRequestReviewed;
  properties: {
    orgId: string;
    projectId: string;
    decision: string;
  };
};

export type TPkiDiscoveryCreatedEvent = {
  event: TelemetryEventType.PkiDiscoveryCreated;
  properties: {
    orgId: string;
    projectId: string;
    discoveryType: string;
  };
};

export type TPkiDiscoveryUpdatedEvent = {
  event: TelemetryEventType.PkiDiscoveryUpdated;
  properties: {
    orgId: string;
    projectId: string;
  };
};

export type TPkiDiscoveryScanTriggeredEvent = {
  event: TelemetryEventType.PkiDiscoveryScanTriggered;
  properties: {
    orgId: string;
    projectId: string;
  };
};

export type TPkiDiscoveryScanCompletedEvent = {
  event: TelemetryEventType.PkiDiscoveryScanCompleted;
  properties: {
    orgId: string;
    projectId: string;
    discoveryType: string;
    status: string;
    certificatesFound: number;
    installationsFound: number;
    durationMs?: number;
  };
};

export type TPkiDiscoveryDeletedEvent = {
  event: TelemetryEventType.PkiDiscoveryDeleted;
  properties: {
    orgId: string;
    projectId: string;
  };
};

export type TSignerCreatedEvent = {
  event: TelemetryEventType.SignerCreated;
  properties: {
    orgId: string;
    projectId: string;
    signerId: string;
  };
};

export type TSignerUpdatedEvent = {
  event: TelemetryEventType.SignerUpdated;
  properties: {
    orgId: string;
    projectId: string;
    signerId: string;
    status?: string;
  };
};

export type TSignerDeletedEvent = {
  event: TelemetryEventType.SignerDeleted;
  properties: {
    orgId: string;
    projectId: string;
    signerId: string;
  };
};

export type TSignerMemberEvent = {
  event:
    | TelemetryEventType.SignerMemberAdded
    | TelemetryEventType.SignerMemberUpdated
    | TelemetryEventType.SignerMemberRemoved;
  properties: {
    orgId: string;
    projectId: string;
    signerId: string;
    memberType: TCertManagerMemberType;
    role?: string;
  };
};

export type TCodeSigningOperationEvent = {
  event: TelemetryEventType.CodeSigningOperation;
  properties: {
    orgId: string;
    projectId: string;
    signerId: string;
  };
};

export type TCertManagerMemberEvent = {
  event:
    | TelemetryEventType.CertManagerMemberAdded
    | TelemetryEventType.CertManagerMemberUpdated
    | TelemetryEventType.CertManagerMemberRemoved;
  properties: {
    orgId: string;
    projectId: string;
    memberType: TCertManagerMemberType;
    role?: string;
  };
};

export type TCertificateCleanupConfiguredEvent = {
  event: TelemetryEventType.CertificateCleanupConfigured;
  properties: {
    orgId: string;
    projectId: string;
    isEnabled: boolean;
  };
};

export type TCertificateCleanupCompletedEvent = {
  event: TelemetryEventType.CertificateCleanupCompleted;
  properties: {
    deletedCount: number;
    projectsProcessed: number;
  };
};

export type TPkiTelemetryEvent =
  | TSignCertificateEvent
  | TIssueCertificateEvent
  | TCaCreatedEvent
  | TCaUpdatedEvent
  | TCaDeletedEvent
  | TCaRenewedEvent
  | TCertificatePolicyCreatedEvent
  | TCertificatePolicyUpdatedEvent
  | TCertificatePolicyDeletedEvent
  | TCertificateProfileCreatedEvent
  | TCertificateProfileUpdatedEvent
  | TCertificateProfileDeletedEvent
  | TPkiApplicationCreatedEvent
  | TPkiApplicationUpdatedEvent
  | TPkiApplicationDeletedEvent
  | TPkiApplicationMemberEvent
  | TPkiApplicationProfileEvent
  | TEnrollmentMethodConfiguredEvent
  | TEnrollmentMethodRemovedEvent
  | TCertificateRevokedEvent
  | TCertificateRenewedEvent
  | TCertificateAutoRenewalFailedEvent
  | TCertificateUpdatedEvent
  | TCertificateDeletedEvent
  | TCertificateExportedEvent
  | TCertManagerProjectExportedEvent
  | TCertificateImportedEvent
  | TCertificatePrivateKeyDownloadedEvent
  | TCertificateRequestCreatedEvent
  | TPkiSyncCreatedEvent
  | TPkiSyncUpdatedEvent
  | TPkiSyncDeletedEvent
  | TPkiSyncExecutedEvent
  | TPkiAlertCreatedEvent
  | TPkiAlertUpdatedEvent
  | TPkiAlertDeletedEvent
  | TPkiApprovalPolicyCreatedEvent
  | TPkiApprovalPolicyUpdatedEvent
  | TPkiApprovalPolicyDeletedEvent
  | TPkiApprovalRequestCreatedEvent
  | TPkiApprovalRequestReviewedEvent
  | TPkiDiscoveryCreatedEvent
  | TPkiDiscoveryUpdatedEvent
  | TPkiDiscoveryScanTriggeredEvent
  | TPkiDiscoveryScanCompletedEvent
  | TPkiDiscoveryDeletedEvent
  | TSignerCreatedEvent
  | TSignerUpdatedEvent
  | TSignerDeletedEvent
  | TSignerMemberEvent
  | TCodeSigningOperationEvent
  | TCertManagerMemberEvent
  | TCertificateCleanupConfiguredEvent
  | TCertificateCleanupCompletedEvent;
