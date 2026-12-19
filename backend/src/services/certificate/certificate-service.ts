/* eslint-disable no-await-in-loop */
import * as x509 from "@peculiar/x509";
import { Knex } from "knex";

import { ProjectMembershipRole, ProjectType, TCertificates } from "@app/db/schemas";
import {
  TCertManagerService,
  ApplicationCertificatePermissionActions,
  ApplicationPermissionSub,
  TApplicationPermissionService
} from "@app/domains/certificates/cert-manager/ce/module";
import { Actor, type TActorContext, type TPrincipalActor } from "@app/domains/lib/actor-context";
import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { sealKnexTransaction } from "@app/domains/lib/transactions";
import {
  ApprovalPolicyType,
  ApprovalRequestStatus,
  PolicyStep,
  StepShortfallKind,
  TApprovalLifecycleService,
  TApprovalPolicyService,
  TApprovalReads,
  TApprovalRequestService,
  TApprovalRequestView,
  TReportApprovedActionFailure
} from "@app/domains/platform/approvals/ce/module";
import { TKmsDataKeyService, TKmsKeyService } from "@app/domains/platform/kms-core/ce/module";
import { Meter, TLicenseService, TUsageMeteringService } from "@app/domains/platform/license/ce/module";
import { TIdentityService } from "@app/domains/platform/machine-identities/ce/module";
import { TActorContextService } from "@app/domains/platform/organizations/ce/module";
import {
  ProjectPermissionCertificateActions,
  ProjectPermissionCertificateProfileActions,
  ProjectPermissionSub,
  TProjectPermissionService
} from "@app/domains/platform/projects/ce/module";
import { EventType, TAuditLogServiceFactory, TCreateAuditLogDTO } from "@app/ee/services/audit-log/audit-log-types";
import { TCertificateAuthorityCrlDALFactory } from "@app/ee/services/certificate-authority-crl/certificate-authority-crl-dal";
import { CertificateSource } from "@app/ee/services/pki-discovery/pki-discovery-types";
import { TKeyStoreFactory } from "@app/keystore/keystore";
import { ActorType } from "@app/lib/auth/actor-types";
import { parsePemCertificateChain } from "@app/lib/certificates/x509-fns";
import { crypto } from "@app/lib/crypto/cryptography";
import {
  doesCompositePrivateKeyMatch,
  findCompositeCombinationForSpki,
  importCompositePrivateKey,
  splitCompositePublicKeySpki
} from "@app/lib/crypto/pqc";
import { BadRequestError, ForbiddenRequestError, NotFoundError, PermissionBoundaryError } from "@app/lib/errors";
import { asSentence } from "@app/lib/fn/string";
import { logger } from "@app/lib/logger";
import { ms } from "@app/lib/ms";
import { getResourceLimits } from "@app/lib/resource-limits";
import { Pkcs12PasswordSchema } from "@app/lib/validator/password-policy";
import { isApprovalRequestExpired } from "@app/services/approval-policy/approval-policy-fns";
import {
  getApprovalRequestAuditLabel,
  getApprovalRequestSubjectMetadata
} from "@app/services/approval-policy/approval-request-fns";
import { TCertDeletionRequestData } from "@app/services/approval-policy/cert-deletion/cert-deletion-policy-types";
import { TCertRevocationRequestData } from "@app/services/approval-policy/cert-revocation/cert-revocation-policy-types";
import { findUsersWhoCanSignIn } from "@app/services/approval-policy/pki-approvers/application-approver-checks";
import { TCertificateActionRequestChecks } from "@app/services/approval-policy/pki-approvers/application-policy-checks";
import {
  CERTIFICATE_ACTIONS,
  TCertificateActionPolicyType
} from "@app/services/approval-policy/pki-approvers/certificate-action-policy-fns";
import { TMatchedCertificateActionPolicy } from "@app/services/approval-policy/pki-approvers/certificate-action-policy-types";
import type { TCaKeySourceServiceFactory } from "@app/services/certificate-authority/ca-key-source/ca-key-source-service";
import { TCertificateAuthorityCertDALFactory } from "@app/services/certificate-authority/certificate-authority-cert-dal";
import { TCertificateAuthorityDALFactory } from "@app/services/certificate-authority/certificate-authority-dal";
import {
  CaCapability,
  CaCrlRegenerationTrigger,
  CaType
} from "@app/services/certificate-authority/certificate-authority-enums";
import { caIssuesFromCsr, caSupportsCapability } from "@app/services/certificate-authority/certificate-authority-maps";
import { TCertificateAuthoritySecretDALFactory } from "@app/services/certificate-authority/certificate-authority-secret-dal";
import { TCertificateAuthorityServiceFactory } from "@app/services/certificate-authority/certificate-authority-service";
import { DigiCertCertificateAuthorityFns } from "@app/services/certificate-authority/digicert/digicert-certificate-authority-fns";
import {
  GCP_CAS_DEVOPS_REVOCATION_REFUSED_MESSAGE,
  isGcpCasDevOpsConfiguration
} from "@app/services/certificate-authority/gcp-cas/gcp-cas-certificate-authority-validators";
import {
  attributeChangeToActor,
  attributeChangeToApprovalRequester,
  attributeChangeToPlatform,
  CERTIFICATE_CHANGE_VIA_BY_ENROLLMENT_TYPE,
  CertificateChangeVia,
  resolveCertificateActorName,
  TCertificateChangeAttribution,
  toStoredCertificateChange,
  TStoredCertificateChange
} from "@app/services/certificate-common/certificate-change-attribution";
import { certificateNotFoundError } from "@app/services/certificate-common/certificate-errors";
import {
  assertCertificateQuotaForProject,
  assertCertificatesPerApplicationLimit,
  isLiveCertificate,
  recordNewCertificateQuotaKey
} from "@app/services/certificate-common/certificate-quota-fns";
import { certificateHasWildcard } from "@app/services/certificate-common/certificate-quota-key";
import {
  CA_TYPE_LABEL,
  CertificateImportLinkageMap,
  TDigiCertExternalMetadata,
  TImportExternalMetadata
} from "@app/services/certificate-common/external-metadata-schemas";
import { assertPkiResourceInActorOrg } from "@app/services/certificate-common/pki-org-scope-fns";
import { TCertificatePolicyServiceFactory } from "@app/services/certificate-policy/certificate-policy-service";
import { TCertificateProfileDALFactory } from "@app/services/certificate-profile/certificate-profile-dal";
import { IssuerType } from "@app/services/certificate-profile/certificate-profile-types";
import { TCertificateRequestDALFactory } from "@app/services/certificate-request/certificate-request-dal";
import { TCertificateSyncDALFactory } from "@app/services/certificate-sync/certificate-sync-dal";
import {
  CertificateApplicationAlertEvent,
  TCertificateAlertEventEmitter
} from "@app/services/certificate/certificate-alert-events";
import { TCertificateBodyDALFactory } from "@app/services/certificate/certificate-body-dal";
import { TCertificateDALFactory } from "@app/services/certificate/certificate-dal";
import { TApiEnrollmentConfigDALFactory } from "@app/services/enrollment-config/api-enrollment-config-dal";
import { TPkiAlertV2QueueServiceFactory } from "@app/services/pki-alert-v2/pki-alert-v2-queue";
import { PkiAlertEventType } from "@app/services/pki-alert-v2/pki-alert-v2-types";
import { TPkiApplicationDALFactory } from "@app/services/pki-application/pki-application-dal";
import { TPkiApplicationProfileDALFactory } from "@app/services/pki-application/pki-application-profile-dal";
import { TPkiCollectionDALFactory } from "@app/services/pki-collection/pki-collection-dal";
import { TPkiCollectionItemDALFactory } from "@app/services/pki-collection/pki-collection-item-dal";
import { TPkiSyncDALFactory } from "@app/services/pki-sync/pki-sync-dal";
import { TPkiSyncQueueFactory } from "@app/services/pki-sync/pki-sync-queue";
import {
  queueCertificateFilterReconcile,
  triggerAutoSyncForCertificate,
  triggerSyncsForDeletedCertificate
} from "@app/services/pki-sync/pki-sync-utils";
import { TProjectDALFactory } from "@app/services/project/project-dal";
import { TResourceMetadataDALFactory } from "@app/services/resource-metadata/resource-metadata-dal";
import { TSignerDALFactory } from "@app/services/signer/signer-dal";
import { TTelemetryServiceFactory } from "@app/services/telemetry/telemetry-service";
import {
  PostHogEventTypes,
  TCertificateDeletedEvent,
  TCertificateRevokedEvent
} from "@app/services/telemetry/telemetry-types";
import { TUserDALFactory } from "@app/services/user/user-dal";

import {
  expandInternalCa,
  getCaCertChain,
  getCaCertChains,
  getInternalCaExpiredAt,
  rebuildCaCrlAfterChange
} from "../certificate-authority/certificate-authority-fns";
import { TInternalCertificateAuthorityDALFactory } from "../certificate-authority/internal/internal-certificate-authority-dal";
import {
  assertCsrMatchesCertificate,
  extractCsrEncodedNames,
  extractEncodedNames
} from "../certificate-common/certificate-csr-utils";
import { parseImportedCustomExtensions } from "../certificate-common/certificate-extension-fns";
import { formatCaLabel } from "../certificate-common/certificate-failure-fns";
import {
  calculateFinalRenewBeforeDays,
  detectSanType,
  resolveEffectiveApiConfig
} from "../certificate-common/certificate-issuance-utils";
import {
  assertCanDeleteOrRequestDeletion,
  assertCanRevokeOrRequestRevocation,
  canActOrRequestCertificateAction
} from "../certificate-common/certificate-permission-fns";
import { validatePqcLicense } from "../certificate-common/certificate-utils";
import {
  buildCsrRenewalCertificateRequest,
  certificateSpanToTtl,
  keepCertificateFactsInCsrRenewal,
  resolveRenewalUsages
} from "../certificate-v3/certificate-renewal-fns";
import { parseExtendedKeyUsages, parseKeyUsages } from "../certificate-v3/certificate-v3-fns";
import { buildMemberActorContext } from "../membership/membership-fns";
import { TOrgDALFactory } from "../org/org-dal";
import {
  assertAcmeCertificateNotDeleted,
  assertCertificateMaterialAvailable,
  assertCertificateNotDeleted,
  assertSignatureAlgorithmsMatch,
  CertificateThumbprintAlgorithm,
  containsCompositeCertificate,
  extractCertificateAlgorithms,
  extractCertificateFields,
  formatFingerprint,
  generatePkcs12FromCertificate,
  getCertificateCredentials,
  getCertificateDisplayName,
  getSerialNumberSpellings,
  normalizePemText,
  normalizeThumbprint,
  parseCertificateBody,
  resolveCertificateStatus,
  revocationReasonToCrlCode,
  softDeleteCertificates
} from "./certificate-fns";
import { TCertificateSecretDALFactory } from "./certificate-secret-dal";
import {
  ApprovedDeletionOutcomeKind,
  ApprovedRevocationFailureStage,
  ApprovedRevocationOutcomeKind,
  CertExtendedKeyUsage,
  CertExtendedKeyUsageOIDToName,
  CertificateDeletionStatus,
  CertificateRevocationSource,
  CertificateRevocationStatus,
  CertificateSoftDeleteOutcomeKind,
  CertKeyUsage,
  CertStatus,
  CrlReason,
  PlatformRevocationOutcome,
  TAssignCertToApplicationDTO,
  TCertificateBasicConstraints,
  TCertificateFingerprints,
  TCertificateSubject,
  TDeleteCertDTO,
  TGetCertBodyDTO,
  TGetCertBundleDTO,
  TGetCertDTO,
  TGetCertPkcs12DTO,
  TGetCertPrivateKeyDTO,
  TImportCertDTO,
  TRevokeCertDTO
} from "./certificate-types";

type TCertificateServiceFactoryDep = {
  certificateDAL: Pick<
    TCertificateDALFactory,
    | "findOneLiveFirst"
    | "findBySerialNumberInOrg"
    | "findSameCertificateRecords"
    | "lockSerialNumber"
    | "update"
    | "find"
    | "findByThumbprintInOrg"
    | "transaction"
    | "create"
    | "findById"
    | "findWithFullDetails"
    | "findLatestRenewalOf"
    | "updateById"
    | "findByIdForUpdate"
    | "primaryNode"
    | "findPendingRevocationApprovalRequest"
    | "findPendingDeletionApprovalRequest"
    | "countByApplication"
    | "countByProfileWithoutApplication"
  >;
  pkiApplicationDAL: Pick<TPkiApplicationDALFactory, "findById">;
  certificateProfileDAL: Pick<TCertificateProfileDALFactory, "findById" | "findByIdWithConfigs">;
  pkiApplicationProfileDAL: Pick<TPkiApplicationProfileDALFactory, "findOneByApplicationAndProfile">;
  apiEnrollmentConfigDAL: Pick<TApiEnrollmentConfigDALFactory, "findById">;
  digicertFns: Pick<ReturnType<typeof DigiCertCertificateAuthorityFns>, "assertOrderMatchesCertificate">;
  certificatePolicyService: Pick<TCertificatePolicyServiceFactory, "validateCertificateRequest">;
  certificateSecretDAL: Pick<TCertificateSecretDALFactory, "findOne" | "create" | "delete">;
  certificateBodyDAL: Pick<TCertificateBodyDALFactory, "findOne" | "create" | "delete">;
  certificateAuthorityDAL: Pick<TCertificateAuthorityDALFactory, "findById" | "findByIdWithAssociatedCa">;
  certificateAuthorityCertDAL: Pick<TCertificateAuthorityCertDALFactory, "findById" | "find">;
  certificateAuthorityCrlDAL: Pick<TCertificateAuthorityCrlDALFactory, "findOne" | "update" | "primaryNode">;
  certificateAuthoritySecretDAL: Pick<TCertificateAuthoritySecretDALFactory, "findOne">;
  pkiCollectionDAL: Pick<TPkiCollectionDALFactory, "findById">;
  pkiCollectionItemDAL: Pick<TPkiCollectionItemDALFactory, "create" | "delete">;
  projectDAL: Pick<TProjectDALFactory, "findProjectBySlug" | "findById" | "find">;
  kmsDataKeyService: TKmsDataKeyService;
  kmsKeyService: TKmsKeyService;
  projectPermissionService: TProjectPermissionService;
  applicationPermissionService: TApplicationPermissionService;
  certificateSyncDAL: Pick<TCertificateSyncDALFactory, "findPkiSyncIdsByCertificateId" | "find">;
  certificateRequestDAL: Pick<TCertificateRequestDALFactory, "update" | "findRequesterOfCertificate">;
  signerDAL: Pick<TSignerDALFactory, "findOne">;
  userDAL: Pick<TUserDALFactory, "findById" | "find">;
  machineIdentityService: Pick<TIdentityService, "findById">;
  actorContextService: Pick<TActorContextService, "forPrincipal" | "forSession">;
  orgDAL: Pick<TOrgDALFactory, "findById" | "findActorsWithActiveOrgAccess" | "findMembership">;
  auditLogService: Pick<TAuditLogServiceFactory, "createAuditLog">;
  pkiSyncDAL: Pick<TPkiSyncDALFactory, "find">;
  pkiSyncQueue: Pick<TPkiSyncQueueFactory, "queuePkiSyncSyncCertificatesById" | "queuePkiSyncLinkMatchingCertificates">;
  certificateAuthorityService: Pick<TCertificateAuthorityServiceFactory, "revokeCertificate">;
  resourceMetadataDAL: Pick<TResourceMetadataDALFactory, "find">;
  pkiAlertV2Queue?: Pick<TPkiAlertV2QueueServiceFactory, "queueCertificateEvent">;
  certificateAlertEventEmitter: Pick<TCertificateAlertEventEmitter, "notify">;
  licenseService: TLicenseService;
  usageMeteringService: TUsageMeteringService;
  certManagerService: TCertManagerService;
  keyStore: Pick<TKeyStoreFactory, "getItem" | "setItemWithExpiry" | "deleteItem" | "acquireLock">;
  caKeySourceService: Pick<TCaKeySourceServiceFactory, "buildSigner">;
  internalCertificateAuthorityDAL: Pick<TInternalCertificateAuthorityDALFactory, "update">;
  approvalPolicyService: Pick<TApprovalPolicyService, "matchPolicy">;
  approvalRequestService: Pick<TApprovalRequestService, "within">;
  approvalLifecycleService: Pick<TApprovalLifecycleService, "within">;
  approvalReads: Pick<TApprovalReads, "findPolicy">;
  certificateActionRequestChecks: TCertificateActionRequestChecks;
  telemetryService: Pick<TTelemetryServiceFactory, "sendPostHogEvents">;
};

const CERTIFICATE_REQUEST_ACTIONS: Record<TCertificateActionPolicyType, ApplicationCertificatePermissionActions> = {
  [ApprovalPolicyType.CertRevocation]: ApplicationCertificatePermissionActions.RequestRevocation,
  [ApprovalPolicyType.CertDeletion]: ApplicationCertificatePermissionActions.RequestDeletion
};

type TApprovedDeletionOutcome =
  | {
      kind: ApprovedDeletionOutcomeKind.Deleted;
      deletedCert: TCertificates;
      pkiSyncIdsHoldingCertificate: string[];
    }
  | { kind: ApprovedDeletionOutcomeKind.AlreadyDeleted }
  | { kind: ApprovedDeletionOutcomeKind.Failed; reason: string };

export type TCertificateServiceFactory = ReturnType<typeof certificateServiceFactory>;

export const certificateServiceFactory = ({
  certificateDAL,
  certificateSecretDAL,
  certificateBodyDAL,
  certificateAuthorityDAL,
  certificateAuthorityCertDAL,
  certificateAuthorityCrlDAL,
  certificateAuthoritySecretDAL,
  pkiCollectionDAL,
  pkiCollectionItemDAL,
  projectDAL,
  kmsDataKeyService,
  kmsKeyService,
  projectPermissionService,
  applicationPermissionService,
  certificateSyncDAL,
  certificateRequestDAL,
  auditLogService,
  pkiSyncDAL,
  pkiSyncQueue,
  certificateAuthorityService,
  resourceMetadataDAL,
  pkiAlertV2Queue,
  certificateAlertEventEmitter,
  pkiApplicationDAL,
  certificateProfileDAL,
  pkiApplicationProfileDAL,
  apiEnrollmentConfigDAL,
  digicertFns,
  certificatePolicyService,
  licenseService,
  usageMeteringService,
  certManagerService,
  keyStore,
  caKeySourceService,
  internalCertificateAuthorityDAL,
  signerDAL,
  userDAL,
  machineIdentityService,
  actorContextService,
  orgDAL,
  approvalPolicyService,
  approvalRequestService,
  approvalLifecycleService,
  approvalReads,
  certificateActionRequestChecks,
  telemetryService
}: TCertificateServiceFactoryDep) => {
  const $assertCertInActorOrg = (
    cert: { projectId: string },
    actorOrgId: string,
    lookup: { id?: string; serialNumber?: string; thumbprint?: string }
  ) =>
    assertPkiResourceInActorOrg({
      projectDAL,
      projectId: cert.projectId,
      actorOrgId,
      notFoundError: () => certificateNotFoundError(lookup)
    });

  const $canActOnCertViaApplication = async (
    cert: { applicationId?: string | null; projectId: string },
    action: ApplicationCertificatePermissionActions,
    actor: TActorContext
  ): Promise<boolean> => {
    if (!cert.applicationId) return false;
    const permission = await applicationPermissionService.getApplicationPermission({
      actor,
      projectId: cert.projectId,
      applicationId: cert.applicationId
    });
    return permission.can({ action, subject: ApplicationPermissionSub.Certificates });
  };
  /**
   * Return details for certificate with serial number [serialNumber]
   */
  const $resolveApplicationName = async (applicationId?: string | null) => {
    if (!applicationId) return null;
    const application = await pkiApplicationDAL.findById(applicationId);
    return application?.name ?? null;
  };

  const $buildRevokePermissionError = (message: string, error?: unknown) =>
    new PermissionBoundaryError({
      message,
      details: {
        missingPermissions: [
          error instanceof PermissionDeniedError && error.denial
            ? { action: error.denial.action, subject: error.denial.subject }
            : { action: ApplicationCertificatePermissionActions.Delete, subject: ApplicationPermissionSub.Certificates }
        ]
      }
    });

  const $assertCanRevokeOrRequestRevocationExplained = async (
    certificate: Parameters<typeof assertCanRevokeOrRequestRevocation>[0]["certificate"],
    actor: TActorContext,
    permissionMessages?: { member: string; nonMember: string }
  ) => {
    try {
      return await assertCanRevokeOrRequestRevocation({
        certificate,
        actor,
        projectPermissionService,
        applicationPermissionService,
        resourceMetadataDAL
      });
    } catch (error) {
      // Rule refusals carry a denial. "Not a member of this application" carries none and must not name the cert or
      // the Application.
      if (permissionMessages && error instanceof PermissionDeniedError) {
        throw $buildRevokePermissionError(
          error.denial ? permissionMessages.member : permissionMessages.nonMember,
          error
        );
      }
      if (permissionMessages && error instanceof ForbiddenRequestError) {
        throw $buildRevokePermissionError(permissionMessages.nonMember, error);
      }
      throw error;
    }
  };

  const $toStoredChange = (change: TCertificateChangeAttribution | TStoredCertificateChange) =>
    toStoredCertificateChange({ userDAL, machineIdentityService }, change);

  // The audit actor for the other records a revocation reaches, matching the revocation's own audit entry: a user or
  // machine identity that revoked directly, or the platform for an approved or system revocation.
  const $sameCertificateAuditActor = async (
    revoker: TStoredCertificateChange | null
  ): Promise<TCreateAuditLogDTO["actor"]> => {
    const platform = { type: ActorType.PLATFORM as const, metadata: {} };
    if (!revoker?.actorId || revoker.via === CertificateChangeVia.ApprovalRequest) return platform;
    if (revoker.actorType === ActorType.IDENTITY) {
      return { type: ActorType.IDENTITY, metadata: { identityId: revoker.actorId, name: revoker.actorName ?? "" } };
    }
    if (revoker.actorType !== ActorType.USER) return platform;
    const user = await userDAL.findById(revoker.actorId).catch((error) => {
      logger.warn(
        error,
        `Failed to read the user who revoked a certificate for its audit log [userId=${revoker.actorId}]`
      );
      return null;
    });
    if (!user) return platform;
    return { type: ActorType.USER, metadata: { userId: revoker.actorId, email: user.email, username: user.username } };
  };

  // Renewal is recorded on the request that produced the replacement. A request from an enrollment protocol client
  // records no requester, so its enrollment type names the client.
  const $findRenewal = async (renewedByCertificateId: string) => {
    const [replacement, requester] = await Promise.all([
      certificateDAL.findById(renewedByCertificateId),
      certificateRequestDAL.findRequesterOfCertificate(renewedByCertificateId)
    ]);
    const via =
      (requester?.requestedVia as CertificateChangeVia | null | undefined) ??
      (requester?.enrollmentType ? CERTIFICATE_CHANGE_VIA_BY_ENROLLMENT_TYPE[requester.enrollmentType] : undefined) ??
      null;
    return {
      renewedAt: replacement?.createdAt ?? null,
      renewedByActorType: (requester?.requestedByActorType as ActorType | null | undefined) ?? null,
      renewedByActorId: requester?.requestedByActorId ?? null,
      renewedByActorName: requester?.requestedByActorName ?? null,
      renewedVia: via
    };
  };

  const $parseStoredCertificateBody = async (cert: { id: string; projectId: string }) => {
    const certBody = await certificateBodyDAL.findOne({ certId: cert.id });
    if (!certBody?.encryptedCertificate) return undefined;

    const certificateManagerKeyId = await kmsDataKeyService.getProjectCertificateKmsKeyId(cert.projectId);
    const kmsDecryptor = await kmsKeyService.decryptWithKmsKey({ kmsId: certificateManagerKeyId });
    const decryptedCert = await kmsDecryptor({ cipherTextBlob: certBody.encryptedCertificate });

    return parseCertificateBody(decryptedCert);
  };

  const getCert = async ({ id, serialNumber, includeDeleted = false, actor }: TGetCertDTO) => {
    // Validation: require either id or serialNumber
    if (!id && !serialNumber) {
      throw new BadRequestError({ message: "Either id or serialNumber must be provided" });
    }

    // Unified lookup - consistent response for both id and serialNumber
    const certWithDetails = await certificateDAL.findWithFullDetails(
      id ? { id } : { serialNumber: serialNumber!, orgId: actor.org.id }
    );

    if (!certWithDetails) {
      throw certificateNotFoundError({ id, serialNumber });
    }
    await $assertCertInActorOrg(certWithDetails, actor.org.id, { id, serialNumber });

    const permission = await projectPermissionService.getProjectPermission({
      actor,
      projectId: certWithDetails.projectId,
      type: ProjectType.CertificateManager
    });

    const metadataRows = await resourceMetadataDAL.find({ certificateId: certWithDetails.id });
    const certMetadata = metadataRows.map(({ key, value }) => ({ key, value: value || "" }));

    const readSubject = {
      commonName: certWithDetails.commonName,
      altNames: certWithDetails.altNames?.split(",").map((s) => s.trim()),
      serialNumber: certWithDetails.serialNumber,
      metadata: certMetadata
    };
    if (
      !permission.can({
        action: ProjectPermissionCertificateActions.Read,
        subject: ProjectPermissionSub.Certificates,
        fields: readSubject
      })
    ) {
      const allowedByApplication = await $canActOnCertViaApplication(
        certWithDetails,
        ApplicationCertificatePermissionActions.Read,
        actor
      );
      if (!allowedByApplication) {
        permission.assert({
          action: ProjectPermissionCertificateActions.Read,
          subject: ProjectPermissionSub.Certificates,
          fields: readSubject
        });
      }
    }

    if (certWithDetails.deletedAt && !includeDeleted) {
      throw new NotFoundError({
        message: `Certificate '${getCertificateDisplayName(certWithDetails)}' was deleted on ${new Date(certWithDetails.deletedAt).toISOString()}.`
      });
    }

    // Extract additional details from the joined result while creating clean cert object
    const { caName, profileName, applicationName, ...cert } = certWithDetails;

    // Extract subject, fingerprints, and basicConstraints
    let certSubject: TCertificateSubject | undefined;
    let fingerprints: TCertificateFingerprints | undefined;
    let basicConstraints: TCertificateBasicConstraints | undefined;

    // NEW: Try to read from database columns first (avoids KMS decryption)
    // Check if any parsed field exists (indicates new certificate with stored data)
    const hasParsedData = cert.fingerprintSha256 || cert.isCA !== null;

    if (hasParsedData) {
      // Build subject from individual columns
      certSubject = {
        commonName: cert.commonName,
        organization: cert.subjectOrganization || undefined,
        organizationalUnit: cert.subjectOrganizationalUnit || undefined,
        country: cert.subjectCountry || undefined,
        state: cert.subjectState || undefined,
        locality: cert.subjectLocality || undefined,
        domainComponents: cert.subjectDomainComponents ? cert.subjectDomainComponents.split(",") : undefined
      };

      // Build fingerprints from columns
      if (cert.fingerprintSha256) {
        fingerprints = {
          sha256: cert.fingerprintSha256,
          sha1: cert.fingerprintSha1 || undefined
        };
      }

      // Build basic constraints
      if (cert.isCA !== null && cert.isCA !== undefined) {
        basicConstraints = {
          isCA: cert.isCA,
          pathLength: cert.pathLength !== null ? cert.pathLength : undefined
        };
      }
    }

    // BACKWARD COMPATIBILITY: Fallback to on-demand parsing for old certificates
    if (!hasParsedData) {
      const parsed = await $parseStoredCertificateBody(cert);
      if (parsed) {
        certSubject = parsed.subject;
        fingerprints = parsed.fingerprints;
        basicConstraints = parsed.basicConstraints;
      }
    }

    // Only deletions from before the name was stored (no deletedVia) read the current name. A newer one whose name
    // couldn't be read stays unnamed rather than following a later rename.
    const deletedByActorName =
      cert.deletedByActorName ??
      (cert.deletedVia
        ? null
        : await resolveCertificateActorName(
            { userDAL, machineIdentityService },
            cert.deletedByActorType,
            cert.deletedByActorId
          ));
    const renewedBy = cert.renewedByCertificateId
      ? await $findRenewal(cert.renewedByCertificateId)
      : {
          renewedAt: null,
          renewedByActorType: null,
          renewedByActorId: null,
          renewedByActorName: null,
          renewedVia: null
        };

    const resolvedRenewalId = await certificateDAL.findLatestRenewalOf(cert);
    let latestRenewalCertificateId: string | null = null;

    if (resolvedRenewalId) {
      const renewal = await certificateDAL.findById(resolvedRenewalId);

      if (renewal) {
        const renewalMetadataRows = await resourceMetadataDAL.find({ certificateId: renewal.id });
        const renewalReadSubject = {
          commonName: renewal.commonName,
          altNames: renewal.altNames?.split(",").map((s) => s.trim()),
          serialNumber: renewal.serialNumber,
          metadata: renewalMetadataRows.map(({ key, value }) => ({ key, value: value || "" }))
        };

        const canReadRenewal =
          permission.can({
            action: ProjectPermissionCertificateActions.Read,
            subject: ProjectPermissionSub.Certificates,
            fields: renewalReadSubject
          }) || (await $canActOnCertViaApplication(renewal, ApplicationCertificatePermissionActions.Read, actor));

        if (canReadRenewal) latestRenewalCertificateId = renewal.id;
      }
    }

    return {
      cert: {
        ...cert,
        subject: certSubject,
        fingerprints,
        basicConstraints,
        caName,
        profileName,
        applicationName,
        latestRenewalCertificateId,
        deletedByActorType: cert.deletedByActorType as ActorType | null | undefined,
        deletedByActorName,
        deletedVia: cert.deletedVia as CertificateChangeVia | null | undefined,
        revokedByActorType: cert.revokedByActorType as ActorType | null | undefined,
        revokedVia: cert.revokedVia as CertificateChangeVia | null | undefined,
        ...renewedBy,
        metadata: certMetadata
      }
    };
  };

  /**
   * Get certificate private key.
   */
  const getCertPrivateKey = async ({ id, serialNumber, actor }: TGetCertPrivateKeyDTO) => {
    const cert = id
      ? await certificateDAL.findById(id)
      : await certificateDAL.findBySerialNumberInOrg({ orgId: actor.org.id, serialNumber });
    if (!cert) {
      throw certificateNotFoundError({ id, serialNumber });
    }
    await $assertCertInActorOrg(cert, actor.org.id, { id, serialNumber });

    const permission = await projectPermissionService.getProjectPermission({
      actor,
      projectId: cert.projectId,
      type: ProjectType.CertificateManager
    });

    const metadataRows = await resourceMetadataDAL.find({ certificateId: cert.id });
    const certMetadata = metadataRows.map(({ key, value }) => ({ key, value: value || "" }));

    const certSubject = {
      commonName: cert.commonName,
      altNames: cert.altNames?.split(",").map((s) => s.trim()),
      serialNumber: cert.serialNumber,
      metadata: certMetadata
    };
    if (cert.applicationId) {
      const allowedByApplication = await $canActOnCertViaApplication(
        cert,
        ApplicationCertificatePermissionActions.ReadPrivateKey,
        actor
      );
      if (!allowedByApplication) {
        throw new ForbiddenRequestError({
          message: "You don't have permission to read this certificate's private key"
        });
      }
    } else {
      permission.assert({
        action: ProjectPermissionCertificateActions.ReadPrivateKey,
        subject: ProjectPermissionSub.Certificates,
        fields: certSubject
      });
    }

    assertCertificateMaterialAvailable(cert);

    const { certPrivateKey } = await getCertificateCredentials({
      certId: cert.id,
      projectId: cert.projectId,
      certificateSecretDAL,
      kmsDataKeyService,
      kmsKeyService
    });

    return {
      cert,
      applicationName: await $resolveApplicationName(cert.applicationId),
      certPrivateKey
    };
  };

  const $matchCertificateActionPolicy = async (
    policyType: TCertificateActionPolicyType,
    cert: { applicationId?: string | null; profileId?: string | null },
    projectId: string
  ) => {
    if (!cert.applicationId || !cert.profileId) return null;

    const profile = await certificateProfileDAL.findById(cert.profileId, certificateDAL.primaryNode());
    if (!profile) return null;

    const policy = (await approvalPolicyService.matchPolicy(policyType, projectId, {
      profileName: profile.slug,
      applicationId: cert.applicationId
    })) as TMatchedCertificateActionPolicy | null;
    if (!policy) return null;

    return { policy, profile };
  };

  const $resolveApprovalRequester = async (
    policyType: TCertificateActionPolicyType,
    actor: ActorType,
    actorId: string
  ) => {
    if (actor === ActorType.USER) {
      const user = await userDAL.findById(actorId);
      return {
        requesterUserId: actorId,
        machineIdentityId: null,
        requesterName: `${user?.firstName || ""} ${user?.lastName || ""}`.trim() || user?.email || "Unknown User",
        requesterEmail: user?.email || ""
      };
    }

    if (actor === ActorType.IDENTITY) {
      const identity = await machineIdentityService.findById(actorId);
      return {
        requesterUserId: null,
        machineIdentityId: actorId,
        requesterName: identity?.name || "Machine Identity",
        requesterEmail: ""
      };
    }

    throw new BadRequestError({
      message: `Only users and machine identities can request a certificate ${CERTIFICATE_ACTIONS[policyType].noun}`
    });
  };

  const $openCertificateActionRequest = async ({
    policyType,
    cert,
    projectId,
    policy,
    requestData,
    actor,
    assertStillActionable
  }: {
    policyType: TCertificateActionPolicyType;
    cert: { id: string; commonName: string; friendlyName?: string | null; serialNumber: string };
    projectId: string;
    policy: TMatchedCertificateActionPolicy;
    requestData: TCertRevocationRequestData | TCertDeletionRequestData;
    actor: TActorContext;
    assertStillActionable: (
      lockedCert: Awaited<ReturnType<typeof certificateDAL.findByIdForUpdate>>,
      tx: Knex
    ) => Promise<void>;
  }) => {
    const { noun, label } = CERTIFICATE_ACTIONS[policyType];
    const certificateName = getCertificateDisplayName(cert);

    policy.steps.forEach((step, index) => {
      const shortfall = PolicyStep.shortfall(step);
      if (shortfall?.kind === StepShortfallKind.NoApprovers) {
        throw new BadRequestError({
          message: `${label} approval policy '${policy.name}' has no approvers who can approve on step ${index + 1}, so nobody could approve this request. Ask an Application Admin to add approvers with an Admin or Operator role to the policy.`
        });
      }
      if (shortfall?.kind === StepShortfallKind.TooFewApprovers) {
        throw new BadRequestError({
          message: `${label} approval policy '${policy.name}' requires ${shortfall.requiredApprovals} approvals on step ${index + 1} but has only ${PolicyStep.formatApproverCount(shortfall.approverCount)} who can approve, so this request could never be approved. Ask an Application Admin to add approvers or lower the step's required approvals.`
        });
      }
    });
    const requester = await $resolveApprovalRequester(policyType, actor.principal.type, actor.principal.id);
    const findPendingRequest =
      policyType === ApprovalPolicyType.CertDeletion
        ? certificateDAL.findPendingDeletionApprovalRequest
        : certificateDAL.findPendingRevocationApprovalRequest;

    const {
      created: { request: approvalRequest, notifyApprovers },
      replaced
    } = await certificateDAL.transaction(async (tx) => {
      // Locking the certificate serializes requests for it, so two concurrent requests can't both pass the pending
      // check below.
      const lockedCert = await certificateDAL.findByIdForUpdate(cert.id, tx);
      await assertStillActionable(lockedCert, tx);

      const pending = await findPendingRequest({ certificateId: cert.id, projectId }, tx);
      let replacedRequest: TApprovalRequestView | null = null;
      if (pending) {
        const decidedMeanwhile = new BadRequestError({
          message: `An earlier ${noun} request for certificate '${certificateName}' was decided while you were making this one. Check the certificate's status and try again.`
        });
        // Approve and reject hold this lock while they record a vote or move the request to its next step, so the
        // step and votes read below can't change before the request is closed.
        const lifecycle = approvalLifecycleService.within(sealKnexTransaction(tx));
        const locked = await lifecycle.lockRequest(pending.id);
        if (locked?.status !== ApprovalRequestStatus.Pending) throw decidedMeanwhile;

        const expired = isApprovalRequestExpired(locked);
        // A request keeps the approvers it was raised with. Once too few of them can approve, it would block every
        // request for this certificate until it expires, which a policy with no maximum TTL never does.
        const undecidable =
          !expired &&
          (await certificateActionRequestChecks.findUndecidableRequestIds(policyType, [locked], tx)).has(locked.id);
        if (!expired && !undecidable) {
          throw new BadRequestError({
            message: `A ${noun} of certificate '${certificateName}' is already waiting for approval.`
          });
        }
        // Expiry is applied lazily, so a lapsed request still reads as pending until something marks it.
        const closed = await lifecycle.closePendingRequest(
          locked.id,
          expired ? ApprovalRequestStatus.Expired : ApprovalRequestStatus.Cancelled
        );
        if (!closed) throw decidedMeanwhile;
        if (undecidable) replacedRequest = locked;
      }

      const created = await approvalRequestService.within(sealKnexTransaction(tx)).createRequestFromPolicy({
        projectId,
        organizationId: actor.org.id,
        policy: {
          id: policy.id,
          type: policy.type,
          scopeType: policy.scopeType ?? null,
          scopeId: policy.scopeId ?? null,
          steps: policy.steps.map((step) => ({
            name: step.name ?? null,
            requiredApprovals: step.requiredApprovals,
            notifyApprovers: step.notifyApprovers ?? null,
            approvers: step.approvers
          }))
        },
        requestData,
        justification: null,
        expiresAt: policy.maxRequestTtl ? new Date(Date.now() + ms(policy.maxRequestTtl)) : null,
        ...requester,
        deferApproverNotification: true
      });
      return { created, replaced: replacedRequest };
    });

    if (replaced) {
      await auditLogService.createAuditLog({
        projectId: replaced.projectId,
        actor: { type: ActorType.PLATFORM, metadata: {} },
        event: {
          type: EventType.APPROVAL_REQUEST_CANCEL,
          metadata: {
            policyType: replaced.type,
            approvalRequestId: replaced.id,
            requesterName: replaced.requesterName,
            requesterEmail: replaced.requesterEmail,
            reason: `The request's approvers can no longer approve it, so a new ${noun} request replaced it.`,
            ...getApprovalRequestSubjectMetadata(replaced)
          }
        }
      });
    }

    await notifyApprovers();

    return {
      approvalRequestId: approvalRequest.id,
      requesterName: approvalRequest.requesterName,
      requesterEmail: approvalRequest.requesterEmail,
      approvalPolicyId: policy.id,
      approvalPolicyName: policy.name
    };
  };

  const $deletionSignerError = () =>
    new BadRequestError({
      message: "Cannot delete certificate because it is currently in use by a code signing signer"
    });

  const $alreadyDeletedError = (
    cert: { commonName: string; friendlyName?: string | null; serialNumber: string },
    deletedAt?: Date | null
  ) =>
    new BadRequestError({
      message: `Certificate '${getCertificateDisplayName(cert)}' was already deleted${deletedAt ? ` on ${new Date(deletedAt).toISOString()}` : ""}.`
    });

  type TSoftDeleteCertificateOutcome =
    | {
        kind: CertificateSoftDeleteOutcomeKind.Deleted;
        deletedCert: TCertificates;
        pkiSyncIdsHoldingCertificate: string[];
      }
    | { kind: CertificateSoftDeleteOutcomeKind.AlreadyDeleted; deletedAt?: Date | null }
    | { kind: CertificateSoftDeleteOutcomeKind.UsedBySigner }
    | { kind: CertificateSoftDeleteOutcomeKind.CoverageChanged; applicationChanged: boolean };

  // Deleting a certificate directly and deleting it after an approval both run these steps, in this order, under the
  // serial number lock. expectedCoverage refuses the delete when the certificate's Application or profile changed
  // since the caller decided whether the deletion needed approval.
  const $softDeleteCertificate = async ({
    certificateId,
    serialNumber,
    deletedBy,
    expectedCoverage
  }: {
    certificateId: string;
    serialNumber: string;
    deletedBy: TCertificateChangeAttribution;
    expectedCoverage?: { applicationId?: string | null; profileId?: string | null };
  }) => {
    const deletion = await $toStoredChange(deletedBy);
    return certificateDAL.transaction(async (tx): Promise<TSoftDeleteCertificateOutcome> => {
      await certificateDAL.lockSerialNumber(serialNumber, tx);
      const locked = await certificateDAL.findByIdForUpdate(certificateId, tx);
      if (!locked || locked.deletedAt) {
        return { kind: CertificateSoftDeleteOutcomeKind.AlreadyDeleted, deletedAt: locked?.deletedAt };
      }
      if (
        expectedCoverage &&
        (locked.applicationId !== expectedCoverage.applicationId || locked.profileId !== expectedCoverage.profileId)
      ) {
        return {
          kind: CertificateSoftDeleteOutcomeKind.CoverageChanged,
          applicationChanged: locked.applicationId !== expectedCoverage.applicationId
        };
      }
      if (await signerDAL.findOne({ certificateId }, tx))
        return { kind: CertificateSoftDeleteOutcomeKind.UsedBySigner };

      const { deletedCertificates, pkiSyncIdsHoldingCertificates } = await softDeleteCertificates(
        { certificateIds: [certificateId], ...deletion },
        {
          certificateDAL,
          certificateBodyDAL,
          certificateSecretDAL,
          certificateRequestDAL,
          pkiCollectionItemDAL,
          certificateSyncDAL
        },
        tx
      );
      const [deletedCert] = deletedCertificates;
      if (!deletedCert) return { kind: CertificateSoftDeleteOutcomeKind.AlreadyDeleted };
      return {
        kind: CertificateSoftDeleteOutcomeKind.Deleted,
        deletedCert,
        pkiSyncIdsHoldingCertificate: pkiSyncIdsHoldingCertificates
      };
    });
  };

  const $finishCertificateDeletion = async (
    {
      deletedCert,
      pkiSyncIdsHoldingCertificate,
      orgId
    }: { deletedCert: TCertificates; pkiSyncIdsHoldingCertificate: string[]; orgId: string },
    auditLogInfo?: TDeleteCertDTO["auditLogInfo"]
  ) => {
    await triggerSyncsForDeletedCertificate(
      deletedCert.id,
      pkiSyncIdsHoldingCertificate,
      { pkiSyncDAL, pkiSyncQueue, auditLogService, pkiApplicationDAL },
      {
        commonName: deletedCert.commonName,
        projectId: deletedCert.projectId,
        applicationId: deletedCert.applicationId
      },
      auditLogInfo
    );

    usageMeteringService.emit(orgId, Meter.ActiveCerts);
    usageMeteringService.emit(orgId, Meter.WildcardCerts);
  };

  /**
   * Delete certificate with serial number [serialNumber]
   */
  const deleteCert = async ({ id, serialNumber, actor, auditLogInfo }: TDeleteCertDTO) => {
    // The row decides whether the deletion needs approval (its Application and profile), so a replica that hasn't
    // seen the certificate join a covered Application would let the caller delete it directly.
    const primary = certificateDAL.primaryNode();
    const cert = id
      ? await certificateDAL.findById(id, primary)
      : await certificateDAL.findBySerialNumberInOrg({ orgId: actor.org.id, serialNumber }, primary);
    if (!cert) {
      throw certificateNotFoundError({ id, serialNumber });
    }
    await $assertCertInActorOrg(cert, actor.org.id, { id, serialNumber });

    const { canDeleteDirectly } = await assertCanDeleteOrRequestDeletion({
      certificate: cert,
      actor,
      projectPermissionService,
      applicationPermissionService,
      resourceMetadataDAL
    });

    if (cert.deletedAt) throw $alreadyDeletedError(cert, cert.deletedAt);

    if (await signerDAL.findOne({ certificateId: cert.id }, primary)) throw $deletionSignerError();

    const approval = await $matchCertificateActionPolicy(ApprovalPolicyType.CertDeletion, cert, cert.projectId);
    if (!approval && !canDeleteDirectly) {
      throw new ForbiddenRequestError({
        message: `Certificate '${getCertificateDisplayName(cert)}' isn't covered by a deletion approval policy, so you need permission to delete it directly. Ask an Application Admin to delete it.`
      });
    }

    // Read before anything is written: a failed read after a commit would answer with an error for a request that
    // was opened or a certificate that was deleted. The direct delete re-checks the Application under the lock
    // (expectedCoverage), and deleting the Application deletes the request opened here, so the name stays the right one.
    const applicationName = await $resolveApplicationName(cert.applicationId);

    if (approval && cert.applicationId) {
      const { policy, profile } = approval;
      const requestData: TCertDeletionRequestData = {
        certificateId: cert.id,
        serialNumber: cert.serialNumber,
        commonName: cert.commonName,
        friendlyName: cert.friendlyName,
        altNames: cert.altNames,
        profileId: profile.id,
        profileName: profile.slug,
        applicationId: cert.applicationId
      };

      const opened = await $openCertificateActionRequest({
        policyType: ApprovalPolicyType.CertDeletion,
        cert,
        projectId: cert.projectId,
        policy,
        requestData,
        actor,
        assertStillActionable: async (lockedCert, tx) => {
          if (!lockedCert || lockedCert.deletedAt) throw $alreadyDeletedError(cert, lockedCert?.deletedAt);
          if (await signerDAL.findOne({ certificateId: cert.id }, tx)) throw $deletionSignerError();
        }
      });

      return {
        status: CertificateDeletionStatus.PendingApproval as const,
        ...opened,
        cert,
        applicationName
      };
    }

    // Coverage was decided from the row read before the lock, so an assignment to an Application that committed
    // since would let this delete skip that Application's deletion policy.
    const outcome = await $softDeleteCertificate({
      certificateId: cert.id,
      serialNumber: cert.serialNumber,
      deletedBy: attributeChangeToActor(actor),
      expectedCoverage: { applicationId: cert.applicationId, profileId: cert.profileId }
    });
    if (outcome.kind === CertificateSoftDeleteOutcomeKind.AlreadyDeleted) {
      throw $alreadyDeletedError(cert, outcome.deletedAt);
    }
    if (outcome.kind === CertificateSoftDeleteOutcomeKind.UsedBySigner) throw $deletionSignerError();
    if (outcome.kind === CertificateSoftDeleteOutcomeKind.CoverageChanged) {
      throw new BadRequestError({
        message: `The ${outcome.applicationChanged ? "Application" : "profile"} of certificate '${getCertificateDisplayName(cert)}' changed while it was being deleted, so it wasn't deleted. Delete it again.`
      });
    }

    const { deletedCert } = outcome;
    await $finishCertificateDeletion({ ...outcome, orgId: actor.org.id }, auditLogInfo);

    return {
      status: CertificateDeletionStatus.Deleted as const,
      deletedCert,
      statusAtDeletion: resolveCertificateStatus(deletedCert),
      applicationName
    };
  };

  const $assertInternalCaIssuedCertificate = async (caId: string, certificatePem: string) => {
    const caCerts = await getCaCertChains({
      caId,
      certificateAuthorityDAL,
      certificateAuthorityCertDAL,
      kmsDataKeyService,
      kmsKeyService
    });

    const leaf = new x509.X509Certificate(certificatePem);
    const verifications = await Promise.all(
      caCerts.map((caCert) =>
        leaf
          .verify({ publicKey: new x509.X509Certificate(caCert.certificate).publicKey, signatureOnly: true })
          .catch(() => false)
      )
    );

    if (!verifications.some(Boolean)) {
      throw new BadRequestError({
        message:
          "This certificate was not issued by the certificate authority behind its profile, so revoking it here would have no effect. Revocation only takes effect through the authority that issued the certificate. Revoke it with its original issuer instead."
      });
    }
  };

  const $findCertificateToRevoke = async ({
    id,
    serialNumber,
    thumbprint,
    orgId
  }: Pick<TRevokeCertDTO, "id" | "serialNumber" | "thumbprint"> & { orgId: string }) => {
    // The row decides whether the revocation needs approval (its Application and profile), so a replica that
    // hasn't seen the certificate join a covered Application would let the caller revoke it directly.
    const primary = certificateDAL.primaryNode();
    let cert: Awaited<ReturnType<typeof certificateDAL.findById>> | undefined;
    if (id) {
      cert = await certificateDAL.findById(id, primary);
    } else if (serialNumber) {
      cert = await certificateDAL.findBySerialNumberInOrg({ orgId, serialNumber }, primary);
    } else if (thumbprint) {
      const { algorithm, fingerprint } = normalizeThumbprint(thumbprint);
      const column = algorithm === CertificateThumbprintAlgorithm.SHA1 ? "fingerprintSha1" : "fingerprintSha256";

      const matches = await certificateDAL.findByThumbprintInOrg(
        {
          orgId,
          column,
          fingerprint,
          limit: 2
        },
        primary
      );
      const activeMatchCount = matches.filter((match) => !match.deletedAt).length;
      if (activeMatchCount === 0 && matches.length > 1) {
        throw new BadRequestError({
          message: "Several deleted certificates match this thumbprint. Revoke by certificate ID instead."
        });
      }
      if (activeMatchCount > 1) {
        throw new BadRequestError({
          message:
            "Multiple certificates match the provided thumbprint. Revoke by certificate ID or serial number instead"
        });
      }
      [cert] = matches;
    } else {
      throw new BadRequestError({
        message: "Must provide a certificate ID, serial number, or thumbprint to revoke"
      });
    }

    if (!cert) {
      throw certificateNotFoundError({ id, serialNumber, thumbprint });
    }

    return cert;
  };

  type TRevocableCertificate = Awaited<ReturnType<typeof $findCertificateToRevoke>>;

  const $resolveRevocableCa = async (cert: TRevocableCertificate) => {
    if (!cert.caId) {
      return { notRevocableReason: "Cannot revoke imported certificates" } as const;
    }

    const ca = await certificateAuthorityDAL.findByIdWithAssociatedCa(cert.caId);

    const caType = (ca.externalCa?.type as CaType) ?? CaType.INTERNAL;
    if (!caSupportsCapability(caType, CaCapability.REVOKE_CERTIFICATES)) {
      return {
        notRevocableReason: "Certificate revocation is not supported by this certificate authority type"
      } as const;
    }

    if (caType === CaType.GCP_CAS && isGcpCasDevOpsConfiguration(ca.externalCa?.configuration)) {
      return { notRevocableReason: GCP_CAS_DEVOPS_REVOCATION_REFUSED_MESSAGE } as const;
    }

    return { ca } as const;
  };

  const $loadRevocationCa = async (cert: TRevocableCertificate) => {
    const revocableCa = await $resolveRevocableCa(cert);
    if ("notRevocableReason" in revocableCa) {
      throw new BadRequestError({ message: revocableCa.notRevocableReason });
    }
    return revocableCa.ca;
  };

  type TRevocationCa = Awaited<ReturnType<typeof $loadRevocationCa>>;

  const $alreadyRevokedError = (cert: TRevocableCertificate) =>
    new BadRequestError({ message: `Certificate '${getCertificateDisplayName(cert)}' is already revoked.` });

  const $assertImportedCertificateIssuedByCa = async (cert: TRevocableCertificate, ca: TRevocationCa) => {
    if (ca.internalCa?.id && cert.profileId && cert.source === CertificateSource.Imported) {
      if (cert.deletedAt) {
        throw new BadRequestError({
          message: `Certificate '${getCertificateDisplayName(cert)}' can't be revoked because it was imported and then deleted on ${cert.deletedAt.toISOString()}.`
        });
      }

      const certBody = await certificateBodyDAL.findOne({ certId: cert.id });
      if (!certBody) {
        throw new NotFoundError({ message: "Certificate body not found" });
      }

      const kmsDecryptor = await kmsKeyService.decryptWithKmsKey({
        kmsId: await kmsDataKeyService.getProjectCertificateKmsKeyId(ca.projectId)
      });
      const decryptedCert = await kmsDecryptor({ cipherTextBlob: certBody.encryptedCertificate });
      await $assertInternalCaIssuedCertificate(ca.id, new x509.X509Certificate(decryptedCert).toString("pem"));
    }
  };

  const $validateRevocationPqcLicense = async (ca: TRevocationCa) => {
    if (ca.internalCa) {
      await validatePqcLicense({
        keyAlgorithm: ca.internalCa.keyAlgorithm,
        projectId: ca.projectId,
        projectDAL,
        licenseService
      });
    }
  };

  const $assertSerialNumberImportable = async (
    { serialNumber, fingerprintSha256 }: { serialNumber: string; fingerprintSha256: string },
    orgId: string,
    tx: Knex
  ) => {
    const revokedCerts = (
      await certificateDAL.find(
        { $in: { serialNumber: getSerialNumberSpellings(serialNumber) }, status: CertStatus.REVOKED },
        { tx }
      )
    ).filter((cert) => !cert.fingerprintSha256 || cert.fingerprintSha256 === fingerprintSha256);
    if (!revokedCerts.length) return;
    const projects = await projectDAL.find(
      { $in: { id: [...new Set(revokedCerts.map((cert) => cert.projectId))] } },
      { tx }
    );
    if (!projects.some((project) => project.orgId === orgId)) return;
    throw new BadRequestError({
      message: `Certificate with serial number '${serialNumber}' is revoked and can't be imported.`
    });
  };

  const $resolveActiveRecord = async (cert: TRevocableCertificate) => {
    if (!cert.deletedAt || !cert.caId) return cert;
    const records = await certificateDAL.findSameCertificateRecords(
      {
        serialNumbers: getSerialNumberSpellings(cert.serialNumber),
        caId: cert.caId,
        fingerprintSha256: cert.fingerprintSha256
      },
      certificateDAL.primaryNode()
    );
    return records.find((record) => !record.deletedAt) ?? cert;
  };

  const $assertCertificateRevocable = async (cert: TRevocableCertificate, ca: TRevocationCa) => {
    if (cert.status === CertStatus.REVOKED) throw $alreadyRevokedError(cert);
    if (ca.externalCa?.type === CaType.ACME) assertAcmeCertificateNotDeleted(cert, ca.name);
    await $assertImportedCertificateIssuedByCa(cert, ca);
    await $validateRevocationPqcLicense(ca);
  };

  // A signer's certificate is revoked through the signer, which also cancels its pending reissue and issuance jobs.
  // A signer can take over a certificate while a revocation request for it is pending, so the approved run checks too.
  const $assertNotUsedBySigner = async (cert: TRevocableCertificate) => {
    if (await signerDAL.findOne({ certificateId: cert.id }, certificateDAL.primaryNode())) {
      throw new BadRequestError({
        message: "This certificate is in use by a code signing signer. Revoke it from the signer instead."
      });
    }
  };

  const $rebuildCrlAfterRevocation = async (ca: TRevocationCa) => {
    if (ca.externalCa?.id || getInternalCaExpiredAt(ca.internalCa?.notAfter)) return undefined;

    const crlRegeneration = await rebuildCaCrlAfterChange({
      caId: ca.id,
      trigger: CaCrlRegenerationTrigger.Revocation,
      auditLogService,
      certificateAuthorityDAL,
      certificateAuthorityCertDAL,
      certificateAuthorityCrlDAL,
      certificateAuthoritySecretDAL,
      certificateDAL,
      kmsDataKeyService,
      kmsKeyService,
      caKeySourceService,
      keyStore
    });
    return crlRegeneration.isRegenerated ? undefined : crlRegeneration.reason;
  };

  const $toRevokedCertificateCa = (ca: TRevocationCa) =>
    ca.externalCa?.id
      ? {
          id: ca.id,
          name: ca.name,
          projectId: ca.projectId,
          status: ca.status,
          enableDirectIssuance: ca.enableDirectIssuance,
          type: ca.externalCa.type,
          externalCa: ca.externalCa
        }
      : expandInternalCa(ca);

  type TRevocationArgs = {
    cert: TRevocableCertificate;
    ca: TRevocationCa;
    revocationReason: CrlReason;
    orgId: string;
    // Null only for a code signing revocation opened before requesters were recorded, shown as not recorded.
    revokedBy: TCertificateChangeAttribution | TStoredCertificateChange | null;
  };

  // revokedAtCa is true once an external CA accepted the revocation; other CAs revoke only in Infisical.
  // alreadyRevokedAtCa means the CA had revoked it before this request, so the revocation isn't the requester's.
  const $revokeAtUpstreamCa = async ({
    cert,
    ca,
    revocationReason
  }: Pick<TRevocationArgs, "cert" | "ca" | "revocationReason">) => {
    if (
      ca.externalCa?.type === CaType.AWS_PCA ||
      ca.externalCa?.type === CaType.AWS_ACM_PUBLIC_CA ||
      ca.externalCa?.type === CaType.DIGICERT ||
      ca.externalCa?.type === CaType.GODADDY ||
      ca.externalCa?.type === CaType.ZEROSSL ||
      ca.externalCa?.type === CaType.ADCS ||
      ca.externalCa?.type === CaType.ACME ||
      ca.externalCa?.type === CaType.GCP_CAS
    ) {
      const { alreadyRevoked } = await certificateAuthorityService.revokeCertificate({
        caId: ca.id,
        serialNumber: cert.serialNumber,
        reason: revocationReason
      });
      return { revokedAtCa: true, alreadyRevokedAtCa: alreadyRevoked };
    }
    return { revokedAtCa: false, alreadyRevokedAtCa: false };
  };

  // A CA that had already revoked the certificate did so on its own, for a reason it doesn't report back, so the
  // revocation is credited to it with no reason rather than to the requester with theirs.
  const $revocationAfterCa = (
    { revokedBy, revocationReason }: Pick<TRevocationArgs, "revokedBy" | "revocationReason">,
    { alreadyRevokedAtCa }: { alreadyRevokedAtCa: boolean }
  ): Pick<TRevocationArgs, "revokedBy" | "revocationReason"> =>
    alreadyRevokedAtCa
      ? {
          revokedBy: attributeChangeToPlatform(CertificateChangeVia.CertificateAuthority),
          revocationReason: CrlReason.UNSPECIFIED
        }
      : { revokedBy, revocationReason };

  // Returns null when the certificate was already revoked by the time the row was locked: a CA that treats
  // revoking an already revoked certificate as success can't tell a racing revocation apart, and recording
  // this one would overwrite the first revocation's date and reason. A platform revocation batch passes
  // `rebuildCrl: false` and rebuilds each CA's CRL once afterwards.
  const $completeRevocation = async ({
    cert,
    ca,
    revocationReason,
    orgId,
    revokedBy,
    rebuildCrl
  }: TRevocationArgs & { rebuildCrl: boolean }) => {
    const revoker = revokedBy ? await $toStoredChange(revokedBy) : null;
    const revokedAt = new Date();
    const revokedCertId = cert.id;
    const recorded = await certificateDAL.transaction(async (tx) => {
      await certificateDAL.lockSerialNumber(cert.serialNumber, tx);
      const locked = await certificateDAL.findByIdForUpdate(revokedCertId, tx);
      if (locked?.status === CertStatus.REVOKED) return null;
      const sameCertificateRecords = await certificateDAL.findSameCertificateRecords(
        {
          serialNumbers: getSerialNumberSpellings(cert.serialNumber),
          caId: ca.id,
          fingerprintSha256: cert.fingerprintSha256,
          orgId
        },
        tx
      );
      const unrevokedRecords = sameCertificateRecords.filter(
        (record) => record.id !== revokedCertId && record.status !== CertStatus.REVOKED
      );
      if (locked?.deletedAt && !ca.externalCa?.id) {
        const activeCopy = unrevokedRecords.find((record) => record.caId === ca.id && !record.deletedAt);
        if (activeCopy) {
          throw new BadRequestError({
            message: `Certificate '${getCertificateDisplayName(cert)}' was imported again while it was being revoked. Revoke it again so the imported certificate's permissions and approval policy apply.`
          });
        }
      }

      // Every record of the certificate on the CA is revoked by the same act, so each one names the same revoker.
      const revocation = {
        revokedAt,
        revocationReason: revocationReasonToCrlCode(revocationReason),
        revokedByActorType: revoker?.actorType ?? null,
        revokedByActorId: revoker?.actorId ?? null,
        revokedByActorName: revoker?.actorName ?? null,
        revokedVia: revoker?.via ?? null
      };
      await certificateDAL.update(
        {
          id: revokedCertId
        },
        {
          status: CertStatus.REVOKED,
          ...revocation
        },
        tx
      );
      const otherRecords = unrevokedRecords.length
        ? await certificateDAL.update(
            { $in: { id: unrevokedRecords.map((record) => record.id) } },
            { status: CertStatus.REVOKED, ...revocation },
            tx
          )
        : [];

      if (!ca.externalCa?.id) {
        await internalCertificateAuthorityDAL.update({ caId: ca.id }, { $incr: { ocspGeneration: 1 } }, tx);
      }
      return { otherRecords };
    });
    if (!recorded) return null;

    const auditActor = recorded.otherRecords.length
      ? await $sameCertificateAuditActor(revoker)
      : { type: ActorType.PLATFORM as const, metadata: {} };
    await Promise.all(
      recorded.otherRecords.map(async (otherRecord) => {
        try {
          await auditLogService.createAuditLog({
            projectId: otherRecord.projectId,
            actor: auditActor,
            event: {
              type: EventType.REVOKE_CERT,
              metadata: {
                certId: otherRecord.id,
                cn: otherRecord.commonName,
                serialNumber: otherRecord.serialNumber,
                applicationId: otherRecord.applicationId,
                applicationName: await $resolveApplicationName(otherRecord.applicationId).catch((error) => {
                  logger.warn(
                    error,
                    `Failed to resolve the application name for another record of a revoked certificate [certId=${otherRecord.id}] [revokedCertId=${revokedCertId}]`
                  );
                  return null;
                }),
                revocationReason,
                source: CertificateRevocationSource.SameCertificate,
                revokedThroughCertId: revokedCertId,
                revokedThroughCertName: getCertificateDisplayName(cert)
              }
            }
          });
        } catch (err) {
          logger.error(
            err,
            `Failed to write the audit log for another record of a revoked certificate [certId=${otherRecord.id}] [revokedCertId=${revokedCertId}]`
          );
        }
      })
    );

    const crlWarning = rebuildCrl ? await $rebuildCrlAfterRevocation(ca) : undefined;

    usageMeteringService.emit(orgId, Meter.ActiveCerts);
    usageMeteringService.emit(orgId, Meter.WildcardCerts);

    for (const revokedRecord of [cert, ...recorded.otherRecords.filter((otherRecord) => !otherRecord.deletedAt)]) {
      if (!revokedRecord.deletedAt) {
        await certificateAlertEventEmitter.notify({
          certificateId: revokedRecord.id,
          projectId: revokedRecord.projectId,
          orgId,
          eventType: CertificateApplicationAlertEvent.Revocation,
          applicationId: revokedRecord.applicationId ?? null
        });
      }

      // Trigger auto sync for PKI syncs connected to this certificate
      await triggerAutoSyncForCertificate(revokedRecord.id, {
        certificateSyncDAL,
        pkiSyncDAL,
        pkiSyncQueue
      });

      if (revokedRecord.applicationId && !revokedRecord.deletedAt) {
        await queueCertificateFilterReconcile(revokedRecord.id, revokedRecord.applicationId, pkiSyncQueue);
      }

      if (!revokedRecord.deletedAt) {
        try {
          await pkiAlertV2Queue?.queueCertificateEvent({
            certificateId: revokedRecord.id,
            projectId: revokedRecord.projectId,
            eventType: PkiAlertEventType.REVOCATION,
            applicationId: revokedRecord.applicationId ?? null
          });
        } catch {
          logger.debug("Failed to queue PKI revocation alert event");
        }
      }
    }

    return { revokedAt, crlWarning };
  };

  const $completeRevocationOrThrow = async (args: TRevocationArgs) => {
    const completed = await $completeRevocation({ ...args, rebuildCrl: true });
    if (!completed) throw $alreadyRevokedError(args.cert);
    return completed;
  };

  // Call the upstream CA first so we don't end up with a cert that's revoked locally but still
  // active at the issuer (e.g., when the upstream rejects the chosen revocation reason).
  const $performRevocation = async (args: TRevocationArgs) => {
    const atCa = await $revokeAtUpstreamCa(args);
    return $completeRevocationOrThrow({ ...args, ...$revocationAfterCa(args, atCa) });
  };

  type TOwnedCertificateRevocationDTO = {
    certificateId: string;
    revocationReason: CrlReason;
    orgId: string;
    // Null only for a code signing revocation opened before requesters were recorded, shown as not recorded.
    revokedBy: TCertificateChangeAttribution | TStoredCertificateChange | null;
  };

  const $findOwnedCertificateWithCa = async (certificateId: string) => {
    const cert = await certificateDAL.findById(certificateId);
    if (!cert) {
      throw certificateNotFoundError({ id: certificateId });
    }
    return { cert, ca: await $loadRevocationCa(cert) };
  };

  const revokeOwnedCertificate = async ({
    certificateId,
    revocationReason,
    orgId,
    revokedBy
  }: TOwnedCertificateRevocationDTO) => {
    const { cert, ca } = await $findOwnedCertificateWithCa(certificateId);
    await $assertCertificateRevocable(cert, ca);
    const { revokedAt, crlWarning } = await $performRevocation({ cert, ca, revocationReason, orgId, revokedBy });
    return { cert, revokedAt, crlWarning };
  };

  const completeOwnedCertificateRevocation = async ({
    certificateId,
    revocationReason,
    orgId,
    revokedBy
  }: TOwnedCertificateRevocationDTO) => {
    const { cert, ca } = await $findOwnedCertificateWithCa(certificateId);
    return $completeRevocationOrThrow({ cert, ca, revocationReason, orgId, revokedBy });
  };

  const revokeCert = async ({ id, serialNumber, thumbprint, revocationReason, actor }: TRevokeCertDTO) => {
    const requestedCert = await $findCertificateToRevoke({ id, serialNumber, thumbprint, orgId: actor.org.id });
    await $assertCertInActorOrg(requestedCert, actor.org.id, { id, serialNumber, thumbprint });
    const cert = await $resolveActiveRecord(requestedCert);
    const ca = await $loadRevocationCa(cert);

    let redirectedPermissionMessages: { member: string; nonMember: string } | undefined;
    if (cert.id !== requestedCert.id && (await projectDAL.findById(cert.projectId))?.orgId === actor.org.id) {
      const redirectedApplicationName = await $resolveApplicationName(cert.applicationId);
      redirectedPermissionMessages = {
        member: redirectedApplicationName
          ? `Certificate '${getCertificateDisplayName(cert)}' was imported again into Application '${redirectedApplicationName}', so revoking it needs permission in '${redirectedApplicationName}'.`
          : `Certificate '${getCertificateDisplayName(cert)}' was imported again, so revoking it needs permission to revoke the imported certificate.`,
        nonMember:
          "This certificate was imported again into an Application you don't have access to, so you can't revoke it."
      };
    }
    const { canRevokeDirectly } = await $assertCanRevokeOrRequestRevocationExplained(
      { ...cert, projectId: ca.projectId },
      actor,
      redirectedPermissionMessages
    );

    await $assertNotUsedBySigner(cert);

    const approval = await $matchCertificateActionPolicy(ApprovalPolicyType.CertRevocation, cert, ca.projectId);
    if (!approval && !canRevokeDirectly) {
      throw new ForbiddenRequestError({
        message: `Certificate '${getCertificateDisplayName(cert)}' isn't covered by a revocation approval policy, so you need permission to revoke it directly. Ask an Application Admin to revoke it.`
      });
    }

    await $assertCertificateRevocable(cert, ca);

    const applicationName = await $resolveApplicationName(cert.applicationId);
    const caResult = $toRevokedCertificateCa(ca);

    if (approval && cert.applicationId) {
      const { policy, profile } = approval;
      const requestData: TCertRevocationRequestData = {
        certificateId: cert.id,
        serialNumber: cert.serialNumber,
        commonName: cert.commonName,
        profileId: profile.id,
        profileName: profile.slug,
        applicationId: cert.applicationId,
        revocationReason
      };

      const opened = await $openCertificateActionRequest({
        policyType: ApprovalPolicyType.CertRevocation,
        cert,
        projectId: ca.projectId,
        policy,
        requestData,
        actor,
        // Another path (an approved request, a sync, a signer) can revoke the certificate after it was read above.
        assertStillActionable: async (lockedCert) => {
          if (lockedCert?.status === CertStatus.REVOKED) throw $alreadyRevokedError(cert);
        }
      });

      return {
        status: CertificateRevocationStatus.PendingApproval as const,
        ...opened,
        cert,
        applicationName,
        ca: caResult
      };
    }

    const { revokedAt, crlWarning } = await $performRevocation({
      cert,
      ca,
      revocationReason,
      orgId: actor.org.id,
      revokedBy: attributeChangeToActor(actor)
    });

    return {
      status: CertificateRevocationStatus.Revoked as const,
      revokedAt,
      cert,
      applicationName,
      ca: caResult,
      crlWarning
    };
  };

  const revokeCertAsPlatform = async ({
    certificateId,
    revocationReason,
    via
  }: {
    certificateId: string;
    revocationReason: CrlReason;
    // The outside system that asked for the revocation.
    via: CertificateChangeVia;
  }) => {
    const matchedCert = await certificateDAL.findById(certificateId, certificateDAL.primaryNode());
    if (!matchedCert) {
      return { outcome: PlatformRevocationOutcome.NotRevocable, reason: "The certificate no longer exists." } as const;
    }
    const cert = await $resolveActiveRecord(matchedCert);
    if (cert.status === CertStatus.REVOKED) return { outcome: PlatformRevocationOutcome.AlreadyRevoked } as const;

    const revocableCa = await $resolveRevocableCa(cert);
    if ("notRevocableReason" in revocableCa) {
      return { outcome: PlatformRevocationOutcome.NotRevocable, reason: revocableCa.notRevocableReason } as const;
    }
    const { ca } = revocableCa;

    const project = await projectDAL.findById(ca.projectId);
    if (!project) {
      return { outcome: PlatformRevocationOutcome.NotRevocable, reason: "The issuing CA no longer exists." } as const;
    }

    const applicationName = await $resolveApplicationName(cert.applicationId);
    await $assertImportedCertificateIssuedByCa(cert, ca);
    const atCa = await $revokeAtUpstreamCa({ cert, ca, revocationReason });
    const revocation = await $completeRevocation({
      cert,
      ca,
      ...$revocationAfterCa({ revokedBy: attributeChangeToPlatform(via), revocationReason }, atCa),
      orgId: project.orgId,
      rebuildCrl: false
    });
    if (!revocation) return { outcome: PlatformRevocationOutcome.AlreadyRevoked } as const;
    return {
      outcome: PlatformRevocationOutcome.Revoked,
      revokedAt: revocation.revokedAt,
      cert,
      applicationName,
      ca: $toRevokedCertificateCa(ca),
      crlWarning: revocation.crlWarning
    } as const;
  };

  const rebuildCrlsAfterPlatformRevocations = async (caIds: string[]) => {
    for (const caId of new Set(caIds)) {
      try {
        // eslint-disable-next-line no-await-in-loop
        await $rebuildCrlAfterRevocation(await certificateAuthorityDAL.findByIdWithAssociatedCa(caId));
      } catch (err) {
        logger.error(
          `Failed to rebuild the CRL after a platform revocation, the hourly CRL rebuild job will retry [caId=${caId}] [error=${err instanceof Error ? err.message : String(err)}]`
        );
      }
    }
  };

  // Revocation and deletion record an approved request's outcome the same way: as the platform, labelled with names
  // that are read best effort, with a failure audited and notified and a success counted for the requester.
  const $approvedActionRecorder = (
    approvalRequest: TApprovalRequestView,
    policyType: TCertificateActionPolicyType,
    certificateId: string,
    reportFailure: TReportApprovedActionFailure
  ) => {
    const { noun } = CERTIFICATE_ACTIONS[policyType];
    const actor = { type: ActorType.PLATFORM as const, metadata: {} };
    const logContext = `[certificateId=${certificateId}] [approvalRequestId=${approvalRequest.id}]`;
    return {
      logContext,
      audit: (event: TCreateAuditLogDTO["event"]) =>
        auditLogService.createAuditLog({ projectId: approvalRequest.projectId, actor, event }),
      // The name only labels the event, so failing to read it mustn't lose the event or the failure notice.
      resolveApplicationName: (id?: string | null) =>
        $resolveApplicationName(id).catch((error) => {
          logger.warn(error, `Failed to read the Application name for an approved ${noun}'s audit event ${logContext}`);
          return null;
        }),
      // Identifying fields come from the request, which always has them: the certificate may be gone or unreadable.
      recordFailure: async (event: TCreateAuditLogDTO["event"], reason: string) => {
        try {
          await auditLogService.createAuditLog({ projectId: approvalRequest.projectId, actor, event });
        } catch (error) {
          logger.error(error, `Failed to record a failed approved ${noun}'s audit event ${logContext}`);
        }
        await reportFailure(reason);
      },
      sendRequesterTelemetry: async (payload: TCertificateRevokedEvent | TCertificateDeletedEvent) => {
        const distinctId = approvalRequest.machineIdentityId
          ? `identity-${approvalRequest.machineIdentityId}`
          : approvalRequest.requesterId && approvalRequest.requesterEmail;
        if (!distinctId) return;
        await telemetryService.sendPostHogEvents({
          ...payload,
          distinctId,
          organizationId: approvalRequest.organizationId
        });
      }
    };
  };

  // An approval can follow the requester's removal from the organization within a replica's lag, and a replica that
  // hasn't seen the removal would let the action run in their name.
  const $hasActiveOrgAccess = async (target: TPrincipalActor, orgId: string) => {
    const primary = certificateDAL.primaryNode();
    if (target.type === ActorType.USER) {
      return (await findUsersWhoCanSignIn({ orgDAL, userDAL }, { orgId, userIds: [target.id] }, primary)).has(
        target.id
      );
    }
    const { identityIds } = await orgDAL.findActorsWithActiveOrgAccess(
      { orgId, userIds: [], identityIds: [target.id] },
      primary
    );
    return identityIds.has(target.id);
  };

  // An approval lets the requester's action go ahead, so it runs only while the requester could still ask for it.
  // Otherwise a member removed from the Application or the org, or whose role lost the request action, gets it done
  // in their name. Returns why the action can't run, or null when it can.
  const $findRequesterRefusal = async (
    approvalRequest: TApprovalRequestView,
    policyType: TCertificateActionPolicyType,
    applicationId: string
  ): Promise<string | null> => {
    const { noun } = CERTIFICATE_ACTIONS[policyType];
    const requester = approvalRequest.requesterName ? `'${approvalRequest.requesterName}'` : "The requester";
    const askAgain = "Someone who can still request it has to request it again.";
    const notRun = `so the approved ${noun} didn't run.`;

    // Deleting the requester clears its ID on the request.
    let target: TPrincipalActor | null = null;
    if (approvalRequest.requesterId) target = Actor.user(approvalRequest.requesterId);
    else if (approvalRequest.machineIdentityId) {
      target = Actor.identity(approvalRequest.machineIdentityId);
    }
    if (!target) return `${requester}, who requested this ${noun}, was deleted, ${notRun} ${askAgain}`;

    const orgId = approvalRequest.organizationId;
    try {
      if (!(await $hasActiveOrgAccess(target, orgId))) {
        const lostAccess =
          target.type === ActorType.USER
            ? "can no longer sign in to the organization"
            : "no longer has access to the organization";
        return `${requester} ${lostAccess}, ${notRun} ${askAgain}`;
      }
      const actor = await buildMemberActorContext(
        { actorContextService, userDAL, machineIdentityService },
        { target, orgId }
      );
      const canStillRequest = await canActOrRequestCertificateAction({
        actor,
        projectId: approvalRequest.projectId,
        applicationId,
        requestAction: CERTIFICATE_REQUEST_ACTIONS[policyType],
        applicationPermissionService
      });
      if (canStillRequest) return null;
    } catch (error) {
      logger.error(
        error,
        `Failed to check the requester of an approved ${noun} [approvalRequestId=${approvalRequest.id}]`
      );
      return `Infisical couldn't check that ${requester === "The requester" ? "the requester" : requester} can still request this ${noun}, ${notRun} Request it again.`;
    }

    const applicationName = await $resolveApplicationName(applicationId).catch(() => null);
    return `${requester} can no longer request ${noun} of certificates in ${applicationName ? `Application '${applicationName}'` : "the certificate's Application"}, ${notRun} ${askAgain}`;
  };

  // Runs as the approval's post-approval routine after the approval has committed, so a failure here can't undo the
  // approval and the requester never sees the error. It records its outcome in the audit log instead and never throws.
  const $runApprovedCertificateAction = async <
    R extends { certificateId: string; applicationId: string },
    O extends { kind: string }
  >(
    approvalRequest: TApprovalRequestView,
    policyType: TCertificateActionPolicyType,
    {
      perform,
      findSettledOutcome,
      fail,
      record
    }: {
      perform: (requestData: R) => Promise<O>;
      findSettledOutcome: (requestData: R) => Promise<O | null>;
      fail: (reason: string) => O;
      record: (requestData: R, outcome: O) => Promise<void>;
    }
  ) => {
    const requestData = approvalRequest.requestData.requestData as unknown as R;
    // Checked before the action starts, outside its transaction, so the permission reads never hold its locks.
    const refusal = await $findRequesterRefusal(approvalRequest, policyType, requestData.applicationId);
    let outcome: O;
    if (!refusal) outcome = await perform(requestData);
    else {
      // When the certificate's state already settles the request (the action was done, or it can't be done at all), that
      // outcome stands: a refusal asking for the action again would be wrong.
      const done = await findSettledOutcome(requestData).catch((error) => {
        logger.warn(
          error,
          `Failed to read the certificate of a refused approved ${CERTIFICATE_ACTIONS[policyType].noun} [approvalRequestId=${approvalRequest.id}]`
        );
        return null;
      });
      outcome = done ?? fail(refusal);
    }
    try {
      await record(requestData, outcome);
    } catch (error) {
      logger.error(
        error,
        `Failed to record the outcome of an approved ${CERTIFICATE_ACTIONS[policyType].noun} [outcome=${outcome.kind}] [certificateId=${requestData.certificateId}] [approvalRequestId=${approvalRequest.id}]`
      );
    }
  };

  type TApprovedRevocationOutcome =
    | { kind: ApprovedRevocationOutcomeKind.Revoked; cert: TRevocableCertificate; crlWarning?: string }
    | { kind: ApprovedRevocationOutcomeKind.AlreadyRevoked }
    | { kind: ApprovedRevocationOutcomeKind.Failed; reason: string };

  // Where the revocation stopped decides what Infisical knows about the certificate afterwards. Before any CA
  // call, Infisical's record is the certificate's state. When the external CA's call fails unexpectedly (a
  // timeout, a 5xx), the CA may or may not have revoked it. After the CA accepted it, Infisical's record is
  // behind the CA's.
  type TApprovedRevocationFailureStageInfo =
    | { at: ApprovedRevocationFailureStage.Infisical }
    | { at: ApprovedRevocationFailureStage.Ca; ca: TRevocationCa }
    | { at: ApprovedRevocationFailureStage.AfterCa; ca: TRevocationCa };

  const $settleFailedApprovedRevocation = async (
    approvalRequestId: string,
    certificateId: string,
    error: unknown,
    stage: TApprovedRevocationFailureStageInfo
  ): Promise<TApprovedRevocationOutcome> => {
    const logContext = `[certificateId=${certificateId}] [approvalRequestId=${approvalRequestId}] [stage=${stage.at}]`;

    let current: TRevocableCertificate | undefined;
    try {
      // A replica may not have this attempt's own committed write yet, and the status decides the outcome.
      current = await certificateDAL.findById(certificateId, certificateDAL.primaryNode());
    } catch (readError) {
      logger.error(error, `Failed to revoke certificate after approval ${logContext}`);
      logger.error(readError, `Failed to read certificate status after a failed approved revocation ${logContext}`);
      return {
        kind: ApprovedRevocationOutcomeKind.Failed,
        reason:
          "Infisical couldn't confirm whether the certificate was revoked. Check its status, and if it is still active, request the revocation again with the same reason."
      };
    }

    if (current?.status === CertStatus.REVOKED) {
      // This request's CA call failed before Infisical wrote anything, so someone else revoked the certificate
      // meanwhile (another request, a direct revoke, a CA sync) and it doesn't carry this request's reason.
      if (stage.at === ApprovedRevocationFailureStage.Ca) {
        logger.warn(
          error,
          `Approved revocation's CA call failed, but the certificate was already revoked ${logContext}`
        );
        return { kind: ApprovedRevocationOutcomeKind.AlreadyRevoked };
      }
      logger.error(error, `Certificate revoked after approval, but a follow-up step failed ${logContext}`);
      return { kind: ApprovedRevocationOutcomeKind.Revoked, cert: current };
    }

    logger.error(error, `Failed to revoke certificate after approval ${logContext}`);

    if (stage.at === ApprovedRevocationFailureStage.AfterCa) {
      // Every CA accepts revoking a certificate it already revoked with the same reason, so a retry records it.
      // AD CS refuses a retry that changes a permanent reason to Certificate Hold, hence "the same reason".
      const recorded = `${formatCaLabel(stage.ca)} accepted the revocation, but Infisical couldn't record it.`;
      return {
        kind: ApprovedRevocationOutcomeKind.Failed,
        reason: current ? `${recorded} Request the revocation again with the same reason to record it.` : recorded
      };
    }

    const message =
      error instanceof BadRequestError ||
      error instanceof NotFoundError ||
      error instanceof RuleViolationError ||
      error instanceof EntityNotFoundError
        ? error.message
        : undefined;
    if (stage.at === ApprovedRevocationFailureStage.Ca) {
      const caLabel = formatCaLabel(stage.ca);
      if (!message) {
        const cause = `Revoking the certificate at ${caLabel} failed with an unexpected error.`;
        return {
          kind: ApprovedRevocationOutcomeKind.Failed,
          reason: current
            ? `${cause} Infisical hasn't marked the certificate as revoked and couldn't confirm its state at the CA. Check its status, and if Infisical shows it as active, request the revocation again with the same reason.`
            : cause
        };
      }
      const cause = `Revoking the certificate at ${caLabel} failed: ${asSentence(message)}`;
      return {
        kind: ApprovedRevocationOutcomeKind.Failed,
        reason: current ? `${cause} Infisical hasn't marked the certificate as revoked.` : cause
      };
    }

    const cause = message ? asSentence(message) : "An unexpected error stopped the revocation.";
    return {
      kind: ApprovedRevocationOutcomeKind.Failed,
      reason:
        current?.status === CertStatus.ACTIVE && !current.deletedAt
          ? `${cause} The certificate is still active.`
          : cause
    };
  };

  // The certificate's state alone can settle an approved revocation before any CA call: it's gone, already revoked, or
  // was deleted and imported again. Both running the revocation and refusing its requester go by this.
  const $readApprovedRevocationTarget = async ({
    certificateId,
    commonName,
    serialNumber
  }: Pick<TCertRevocationRequestData, "certificateId" | "commonName" | "serialNumber">): Promise<
    | { settled: TApprovedRevocationOutcome; cert?: undefined }
    | { settled: null; cert: NonNullable<Awaited<ReturnType<typeof certificateDAL.findById>>> }
  > => {
    const cert = await certificateDAL.findById(certificateId, certificateDAL.primaryNode());
    if (!cert) {
      return {
        settled: {
          kind: ApprovedRevocationOutcomeKind.Failed,
          reason: `Certificate '${getCertificateDisplayName({ commonName, serialNumber })}' no longer exists.`
        }
      };
    }
    if (cert.status === CertStatus.REVOKED) {
      return { settled: { kind: ApprovedRevocationOutcomeKind.AlreadyRevoked } };
    }
    const activeRecord = await $resolveActiveRecord(cert);
    if (activeRecord.id !== cert.id) {
      if (activeRecord.status === CertStatus.REVOKED) {
        return { settled: { kind: ApprovedRevocationOutcomeKind.AlreadyRevoked } };
      }
      return {
        settled: {
          kind: ApprovedRevocationOutcomeKind.Failed,
          reason: `Certificate '${getCertificateDisplayName(cert)}' was deleted and imported again after this request was made. Request revocation of the imported certificate instead, so its approval policy applies.`
        }
      };
    }
    return { settled: null, cert };
  };

  const $revokeForApproval = async (
    approvalRequest: TApprovalRequestView,
    requestData: TCertRevocationRequestData
  ): Promise<TApprovedRevocationOutcome> => {
    const { certificateId, revocationReason } = requestData;
    let stage: TApprovedRevocationFailureStageInfo = { at: ApprovedRevocationFailureStage.Infisical };
    try {
      const target = await $readApprovedRevocationTarget(requestData);
      if (target.settled) return target.settled;
      const { cert } = target;

      const ca = await $loadRevocationCa(cert);
      await $assertCertificateRevocable(cert, ca);
      await $assertNotUsedBySigner(cert);
      let atCa: Awaited<ReturnType<typeof $revokeAtUpstreamCa>>;
      try {
        atCa = await $revokeAtUpstreamCa({ cert, ca, revocationReason });
      } catch (error) {
        return await $settleFailedApprovedRevocation(approvalRequest.id, certificateId, error, {
          at: ApprovedRevocationFailureStage.Ca,
          ca
        });
      }
      if (atCa.revokedAtCa) stage = { at: ApprovedRevocationFailureStage.AfterCa, ca };
      const completed = await $completeRevocation({
        cert,
        ca,
        ...$revocationAfterCa(
          { revokedBy: attributeChangeToApprovalRequester(approvalRequest), revocationReason },
          atCa
        ),
        orgId: approvalRequest.organizationId,
        rebuildCrl: true
      });
      if (!completed) return { kind: ApprovedRevocationOutcomeKind.AlreadyRevoked };
      return { kind: ApprovedRevocationOutcomeKind.Revoked, cert, crlWarning: completed.crlWarning };
    } catch (error) {
      return $settleFailedApprovedRevocation(approvalRequest.id, certificateId, error, stage);
    }
  };

  const $recordApprovedRevocation = async (
    approvalRequest: TApprovalRequestView,
    { certificateId, commonName, serialNumber, applicationId, revocationReason }: TCertRevocationRequestData,
    outcome: TApprovedRevocationOutcome,
    reportFailure: TReportApprovedActionFailure
  ) => {
    const recorder = $approvedActionRecorder(
      approvalRequest,
      ApprovalPolicyType.CertRevocation,
      certificateId,
      reportFailure
    );

    if (outcome.kind === ApprovedRevocationOutcomeKind.AlreadyRevoked) {
      logger.info(`Approved revocation skipped: certificate already revoked ${recorder.logContext}`);
      return;
    }

    const requester = { requesterName: approvalRequest.requesterName, requesterEmail: approvalRequest.requesterEmail };

    if (outcome.kind === ApprovedRevocationOutcomeKind.Failed) {
      await recorder.recordFailure(
        {
          type: EventType.CERT_REVOCATION_FAILED,
          metadata: {
            certId: certificateId,
            cn: commonName,
            serialNumber,
            applicationId,
            applicationName: await recorder.resolveApplicationName(applicationId),
            revocationReason,
            approvalRequestId: approvalRequest.id,
            ...requester,
            error: outcome.reason
          }
        },
        outcome.reason
      );
      return;
    }

    const { cert, crlWarning } = outcome;
    await recorder.audit({
      type: EventType.REVOKE_CERT,
      metadata: {
        certId: cert.id,
        cn: cert.commonName,
        serialNumber: cert.serialNumber,
        applicationId: cert.applicationId,
        applicationName: await recorder.resolveApplicationName(cert.applicationId),
        revocationReason,
        approvalRequestId: approvalRequest.id,
        ...requester,
        crlWarning
      }
    });
    await recorder.sendRequesterTelemetry({
      event: PostHogEventTypes.CertificateRevoked,
      properties: { orgId: approvalRequest.organizationId, projectId: approvalRequest.projectId, revocationReason }
    });
  };

  const revokeApprovedCertificate = (
    approvalRequest: TApprovalRequestView,
    reportFailure: TReportApprovedActionFailure
  ) =>
    $runApprovedCertificateAction(approvalRequest, ApprovalPolicyType.CertRevocation, {
      perform: (requestData: TCertRevocationRequestData) => $revokeForApproval(approvalRequest, requestData),
      findSettledOutcome: async (requestData) => (await $readApprovedRevocationTarget(requestData)).settled,
      fail: (reason): TApprovedRevocationOutcome => ({ kind: ApprovedRevocationOutcomeKind.Failed, reason }),
      record: (requestData, outcome) => $recordApprovedRevocation(approvalRequest, requestData, outcome, reportFailure)
    });

  const $deleteForApproval = async (
    approvalRequest: TApprovalRequestView,
    {
      certificateId,
      commonName,
      friendlyName,
      serialNumber,
      applicationId,
      profileId,
      profileName
    }: TCertDeletionRequestData
  ): Promise<TApprovedDeletionOutcome> => {
    // The certificate shows as deleted by whoever asked for it, through the approval request.
    const deletedBy = attributeChangeToApprovalRequester(approvalRequest);
    try {
      // The request was approved for its Application and profile. The certificate leaves the profile when the profile
      // is detached and deleted while the request waits, and can leave the Application if it's deleted in the moment
      // between the approval and this routine; either way it isn't deleted under that approval.
      const outcome = await $softDeleteCertificate({
        certificateId,
        serialNumber,
        deletedBy,
        expectedCoverage: { applicationId, profileId }
      });
      const certificateName = getCertificateDisplayName({ commonName, friendlyName, serialNumber });
      switch (outcome.kind) {
        // A certificate whose CA was deleted is gone with it, which is the end the request asked for.
        case CertificateSoftDeleteOutcomeKind.AlreadyDeleted:
          return { kind: ApprovedDeletionOutcomeKind.AlreadyDeleted };
        case CertificateSoftDeleteOutcomeKind.Deleted:
          return {
            kind: ApprovedDeletionOutcomeKind.Deleted,
            deletedCert: outcome.deletedCert,
            pkiSyncIdsHoldingCertificate: outcome.pkiSyncIdsHoldingCertificate
          };
        case CertificateSoftDeleteOutcomeKind.UsedBySigner:
          return {
            kind: ApprovedDeletionOutcomeKind.Failed,
            reason: `Certificate '${certificateName}' is now used by a code signing signer, so it wasn't deleted. Remove it from the signer, then delete it again.`
          };
        case CertificateSoftDeleteOutcomeKind.CoverageChanged:
          return {
            kind: ApprovedDeletionOutcomeKind.Failed,
            reason: outcome.applicationChanged
              ? `Certificate '${certificateName}' is no longer in this request's Application, so it wasn't deleted. Delete it again to apply the rules that cover it now.`
              : `Certificate '${certificateName}' is no longer in profile '${profileName}', which this request was made for, so it wasn't deleted. Delete it again to apply the rules that cover it now.`
          };
        default: {
          const unhandled: never = outcome;
          throw new Error(`Unhandled outcome for an approved deletion [outcome=${JSON.stringify(unhandled)}]`);
        }
      }
    } catch (error) {
      logger.error(
        error,
        `Failed to delete certificate after approval [certificateId=${certificateId}] [approvalRequestId=${approvalRequest.id}]`
      );
      return {
        kind: ApprovedDeletionOutcomeKind.Failed,
        reason: "An unexpected error stopped the deletion, so the certificate wasn't deleted. Delete it again to retry."
      };
    }
  };

  const $recordApprovedDeletion = async (
    approvalRequest: TApprovalRequestView,
    { certificateId, commonName, friendlyName, serialNumber, applicationId }: TCertDeletionRequestData,
    outcome: TApprovedDeletionOutcome,
    reportFailure: TReportApprovedActionFailure
  ) => {
    const recorder = $approvedActionRecorder(
      approvalRequest,
      ApprovalPolicyType.CertDeletion,
      certificateId,
      reportFailure
    );

    if (outcome.kind === ApprovedDeletionOutcomeKind.AlreadyDeleted) {
      logger.info(`Approved deletion skipped: certificate already deleted ${recorder.logContext}`);
      return;
    }

    // The policy only labels the events, so failing to read it mustn't lose them.
    const policy = approvalRequest.policyId
      ? await approvalReads.findPolicy(approvalRequest.policyId).catch((error) => {
          logger.warn(
            error,
            `Failed to read the approval policy for an approved deletion's audit event ${recorder.logContext}`
          );
          return undefined;
        })
      : undefined;
    const approvalLabel = getApprovalRequestAuditLabel(approvalRequest, policy);

    if (outcome.kind === ApprovedDeletionOutcomeKind.Failed) {
      await recorder.recordFailure(
        {
          type: EventType.CERT_DELETION_FAILED,
          metadata: {
            certId: certificateId,
            cn: commonName,
            friendlyName,
            serialNumber,
            applicationId,
            applicationName: await recorder.resolveApplicationName(applicationId),
            ...approvalLabel,
            error: outcome.reason
          }
        },
        outcome.reason
      );
      return;
    }

    const { deletedCert } = outcome;
    await $finishCertificateDeletion({ ...outcome, orgId: approvalRequest.organizationId });

    await recorder.audit({
      type: EventType.DELETE_CERT,
      metadata: {
        certId: deletedCert.id,
        cn: deletedCert.commonName,
        friendlyName: deletedCert.friendlyName,
        serialNumber: deletedCert.serialNumber,
        notAfter: deletedCert.notAfter.toISOString(),
        source: (deletedCert.source as CertificateSource | null) ?? CertificateSource.Issued,
        statusAtDeletion: resolveCertificateStatus(deletedCert),
        applicationId: deletedCert.applicationId,
        applicationName: await recorder.resolveApplicationName(deletedCert.applicationId),
        ...approvalLabel
      }
    });
    await recorder.sendRequesterTelemetry({
      event: PostHogEventTypes.CertificateDeleted,
      properties: { orgId: approvalRequest.organizationId, projectId: approvalRequest.projectId }
    });
  };

  const deleteApprovedCertificate = (
    approvalRequest: TApprovalRequestView,
    reportFailure: TReportApprovedActionFailure
  ) =>
    $runApprovedCertificateAction(approvalRequest, ApprovalPolicyType.CertDeletion, {
      perform: (requestData: TCertDeletionRequestData) => $deleteForApproval(approvalRequest, requestData),
      findSettledOutcome: async ({ certificateId }): Promise<TApprovedDeletionOutcome | null> => {
        const cert = await certificateDAL.findById(certificateId, certificateDAL.primaryNode());
        return !cert || cert.deletedAt ? { kind: ApprovedDeletionOutcomeKind.AlreadyDeleted } : null;
      },
      fail: (reason): TApprovedDeletionOutcome => ({ kind: ApprovedDeletionOutcomeKind.Failed, reason }),
      record: (requestData, outcome) => $recordApprovedDeletion(approvalRequest, requestData, outcome, reportFailure)
    });

  /**
   * Return certificate body and certificate chain for certificate with
   * serial number [serialNumber]
   */
  const getCertBody = async ({ id, serialNumber, actor }: TGetCertBodyDTO) => {
    const cert = id
      ? await certificateDAL.findById(id)
      : await certificateDAL.findBySerialNumberInOrg({ orgId: actor.org.id, serialNumber });
    if (!cert) {
      throw certificateNotFoundError({ id, serialNumber });
    }
    await $assertCertInActorOrg(cert, actor.org.id, { id, serialNumber });

    const permission = await projectPermissionService.getProjectPermission({
      actor,
      projectId: cert.projectId,
      type: ProjectType.CertificateManager
    });

    const metadataRows = await resourceMetadataDAL.find({ certificateId: cert.id });
    const certMetadata = metadataRows.map(({ key, value }) => ({ key, value: value || "" }));

    const readSubject = {
      commonName: cert.commonName,
      altNames: cert.altNames?.split(",").map((s) => s.trim()),
      serialNumber: cert.serialNumber,
      friendlyName: cert.friendlyName,
      status: cert.status,
      metadata: certMetadata
    };
    if (
      !permission.can({
        action: ProjectPermissionCertificateActions.Read,
        subject: ProjectPermissionSub.Certificates,
        fields: readSubject
      })
    ) {
      const allowedByApplication = await $canActOnCertViaApplication(
        cert,
        ApplicationCertificatePermissionActions.Read,
        actor
      );
      if (!allowedByApplication) {
        permission.assert({
          action: ProjectPermissionCertificateActions.Read,
          subject: ProjectPermissionSub.Certificates,
          fields: readSubject
        });
      }
    }

    assertCertificateMaterialAvailable(cert);

    const certBody = await certificateBodyDAL.findOne({ certId: cert.id });

    if (!certBody) {
      throw new NotFoundError({ message: "Certificate body not found" });
    }

    if (!certBody.encryptedCertificate) {
      throw new BadRequestError({ message: "Certificate data not available" });
    }

    const certificateManagerKeyId = await kmsDataKeyService.getProjectCertificateKmsKeyId(cert.projectId);

    const kmsDecryptor = await kmsKeyService.decryptWithKmsKey({
      kmsId: certificateManagerKeyId
    });
    const decryptedCert = await kmsDecryptor({
      cipherTextBlob: certBody.encryptedCertificate
    });

    const certObj = new x509.X509Certificate(decryptedCert);

    let certificateChain = null;

    // On newer certs the certBody.encryptedCertificateChain column will always exist.
    // Older certs will have a caCertId which will be used as a fallback mechanism for structuring the chain.
    if (certBody.encryptedCertificateChain) {
      const decryptedCertChain = await kmsDecryptor({
        cipherTextBlob: certBody.encryptedCertificateChain
      });
      certificateChain = decryptedCertChain.toString();
    } else if (cert.caCertId) {
      const { caCert, caCertChain } = await getCaCertChain({
        caCertId: cert.caCertId,
        certificateAuthorityDAL,
        certificateAuthorityCertDAL,
        kmsDataKeyService,
        kmsKeyService
      });

      certificateChain = `${caCert}\n${caCertChain}`.trim();
    }

    return {
      certificate: certObj.toString("pem"),
      certificateChain,
      serialNumber: certObj.serialNumber,
      cert,
      applicationName: await $resolveApplicationName(cert.applicationId)
    };
  };

  type TImportedCertificateFacts = {
    serialNumber: string;
    commonName: string;
    altNames?: string;
    keyUsages: CertKeyUsage[];
    extendedKeyUsages: CertExtendedKeyUsage[];
    certificatePem: string;
    leafCert: x509.X509Certificate;
    notBefore: Date;
    notAfter: Date;
    fields: ReturnType<typeof extractCertificateFields>;
    algorithms: ReturnType<typeof extractCertificateAlgorithms>;
  };

  const $buildImportCertificateVerifier =
    ({
      policyId,
      profileName,
      verifyWithProvider
    }: {
      policyId: string;
      profileName: string;
      verifyWithProvider?: (certificatePem: string) => Promise<Pick<TDigiCertExternalMetadata, "certificateId">>;
    }) =>
    async (cert: TImportedCertificateFacts) => {
      const providerMetadata = verifyWithProvider ? await verifyWithProvider(cert.certificatePem) : {};

      const validation = await certificatePolicyService.validateCertificateRequest(
        policyId,
        {
          commonName: cert.commonName || undefined,
          organization: cert.fields.subjectOrganization ?? undefined,
          organizationalUnit: cert.fields.subjectOrganizationalUnit ?? undefined,
          country: cert.fields.subjectCountry ?? undefined,
          state: cert.fields.subjectState ?? undefined,
          locality: cert.fields.subjectLocality ?? undefined,
          domainComponents: cert.fields.subjectDomainComponents?.split(",") ?? undefined,
          keyUsages: parseKeyUsages(cert.keyUsages),
          extendedKeyUsages: parseExtendedKeyUsages(cert.extendedKeyUsages),
          subjectAlternativeNames: cert.altNames
            ? cert.altNames.split(",").map((san) => detectSanType(san.trim()))
            : [],
          validity: { ttl: certificateSpanToTtl(cert.notBefore, cert.notAfter) },
          keyAlgorithm: cert.algorithms.keyAlgorithm,
          signatureAlgorithm: cert.algorithms.signatureAlgorithm,
          ...(cert.fields.isCA && {
            basicConstraints: { isCA: true, pathLength: cert.fields.pathLength ?? undefined }
          })
        },
        { encodedNames: extractEncodedNames(cert.leafCert), isSubjectSigned: true }
      );

      if (!validation.isValid) {
        const violations = validation.errors.map((error) => `- ${error}`).join("\n");
        throw new BadRequestError({
          message: `This certificate does not satisfy the policy of certificate profile '${profileName}':\n${violations}\nAttach a profile whose policy allows this certificate, or import it without one to track it for visibility and expiry alerts only.`
        });
      }

      return providerMetadata;
    };

  const $resolveImportLinkage = async ({
    profileId,
    projectId,
    applicationId,
    externalMetadata,
    actor
  }: {
    profileId: string;
    projectId: string;
    applicationId?: string;
    externalMetadata?: TImportExternalMetadata;
    actor: TActorContext;
  }) => {
    const profile = await certificateProfileDAL.findByIdWithConfigs(profileId);
    if (!profile || profile.projectId !== projectId) {
      throw new NotFoundError({ message: `Certificate profile with ID '${profileId}' not found` });
    }

    if (applicationId) {
      const attachment = await pkiApplicationProfileDAL.findOneByApplicationAndProfile(applicationId, profileId);
      if (!attachment) {
        throw new BadRequestError({
          message: `Certificate profile '${profile.slug}' is not attached to this Application.`
        });
      }

      const permission = await applicationPermissionService.getApplicationPermission({
        actor,
        projectId,
        applicationId
      });
      permission.assert({
        action: ProjectPermissionCertificateProfileActions.IssueCert,
        subject: ProjectPermissionSub.CertificateProfiles
      });
    } else {
      const permission = await projectPermissionService.getProjectPermission({
        actor,
        projectId,
        type: ProjectType.CertificateManager
      });
      permission.assert({
        action: ProjectPermissionCertificateProfileActions.IssueCert,
        subject: ProjectPermissionSub.CertificateProfiles,
        fields: { slug: profile.slug }
      });
    }

    if (!profile.caId) {
      if (profile.issuerType !== IssuerType.SELF_SIGNED) {
        throw new BadRequestError({
          message: `Certificate profile '${profile.slug}' is not backed by a certificate authority, so it cannot manage an imported certificate.`
        });
      }

      if (externalMetadata) {
        throw new BadRequestError({
          message: `Certificate profile '${profile.slug}' is self-signed, so it needs no identifier from an external provider. Remove 'externalMetadata' from the request.`
        });
      }

      return {
        caId: null,
        caType: null,
        externalMetadata: undefined,
        profileName: profile.slug,
        policyId: profile.certificatePolicyId,
        caName: null,
        profileApiConfig: profile.apiConfig,
        verifyCertificate: $buildImportCertificateVerifier({
          policyId: profile.certificatePolicyId,
          profileName: profile.slug
        })
      };
    }

    const caType = (profile.certificateAuthority?.externalType as CaType) ?? CaType.INTERNAL;
    const caName = profile.certificateAuthority?.name ?? null;
    const linkage = CertificateImportLinkageMap[caType];
    if (!linkage) {
      throw new BadRequestError({
        message: `Linking an imported certificate to a ${CA_TYPE_LABEL[caType] ?? caType} certificate authority is not supported yet.`
      });
    }

    if (!linkage.externalMetadataSchema) {
      if (externalMetadata) {
        throw new BadRequestError({
          message: `Certificate profile '${profile.slug}' issues from ${CA_TYPE_LABEL[caType] ?? caType}, which needs no identifier from an external provider. Remove 'externalMetadata' from the request.`
        });
      }
      return {
        caId: profile.caId,
        caType,
        externalMetadata: undefined,
        profileName: profile.slug,
        policyId: profile.certificatePolicyId,
        caName,
        profileApiConfig: profile.apiConfig,
        verifyCertificate: $buildImportCertificateVerifier({
          policyId: profile.certificatePolicyId,
          profileName: profile.slug
        })
      };
    }

    if (!externalMetadata) {
      throw new BadRequestError({
        message: `Certificate profile '${profile.slug}' issues from ${CA_TYPE_LABEL[caType] ?? caType}. Supply this certificate's ${linkage.referenceLabel ?? "provider identifier"} in 'externalMetadata' so Infisical can renew and revoke it.`
      });
    }

    const parsed = linkage.externalMetadataSchema.safeParse(externalMetadata);
    if (!parsed.success) {
      throw new BadRequestError({
        message: `'externalMetadata' is not a valid ${linkage.referenceLabel ?? "provider identifier"}.`
      });
    }

    const { caId } = profile;
    const parsedMetadata = parsed.data as TImportExternalMetadata;
    const { verifyCertificate } = linkage;

    return {
      caId,
      caType,
      externalMetadata: parsedMetadata,
      profileName: profile.slug,
      policyId: profile.certificatePolicyId,
      caName,
      profileApiConfig: profile.apiConfig,
      verifyCertificate: $buildImportCertificateVerifier({
        policyId: profile.certificatePolicyId,
        profileName: profile.slug,
        verifyWithProvider: verifyCertificate
          ? (certificatePem: string) =>
              verifyCertificate({ caId, externalMetadata: parsedMetadata, certificatePem }, { digicertFns })
          : undefined
      })
    };
  };

  const $findDeletedRecordsOnCa = async (
    { serialNumber, fingerprintSha256 }: { serialNumber: string; fingerprintSha256: string },
    caId: string,
    tx: Knex
  ) =>
    (
      await certificateDAL.findSameCertificateRecords(
        { serialNumbers: getSerialNumberSpellings(serialNumber), caId, fingerprintSha256 },
        tx
      )
    ).filter((record) => record.deletedAt);

  const $assertCanReimportDeletedRecords = async (
    leafIdentity: { serialNumber: string; fingerprintSha256: string },
    {
      caId,
      projectId,
      applicationId,
      profileId,
      actor
    }: {
      caId: string;
      projectId: string;
      applicationId?: string | null;
      profileId?: string | null;
      actor: TActorContext;
    }
  ) => {
    const deletedRecords = await $findDeletedRecordsOnCa(leafIdentity, caId, certificateDAL.primaryNode());
    for (const deletedRecord of deletedRecords) {
      const isSameApplicationAndProfile =
        Boolean(deletedRecord.applicationId) &&
        deletedRecord.projectId === projectId &&
        deletedRecord.applicationId === applicationId &&
        deletedRecord.profileId === profileId;
      if (isSameApplicationAndProfile) continue;

      const applicationName = await $resolveApplicationName(deletedRecord.applicationId);
      const permissionMessage = applicationName
        ? `Certificate '${getCertificateDisplayName(deletedRecord)}' was deleted from Application '${applicationName}'. Importing it again needs permission to revoke it in '${applicationName}'.`
        : `Certificate '${getCertificateDisplayName(deletedRecord)}' was deleted. Importing it again needs permission to revoke it.`;
      const { canRevokeDirectly } = await $assertCanRevokeOrRequestRevocationExplained(deletedRecord, actor, {
        member: permissionMessage,
        nonMember:
          "Importing this certificate again needs permission to revoke a deleted copy of it in an Application you don't have access to."
      });
      const recordApproval = await $matchCertificateActionPolicy(
        ApprovalPolicyType.CertRevocation,
        deletedRecord,
        deletedRecord.projectId
      );
      if (!recordApproval && !canRevokeDirectly) throw $buildRevokePermissionError(permissionMessage);
      if (recordApproval) {
        const copyApproval = await $matchCertificateActionPolicy(
          ApprovalPolicyType.CertRevocation,
          { ...deletedRecord, applicationId: applicationId ?? null, profileId: profileId ?? null },
          projectId
        );
        if (copyApproval?.policy.id !== recordApproval.policy.id) {
          throw new BadRequestError({
            message: `Certificate '${getCertificateDisplayName(deletedRecord)}' is covered by revocation approval policy '${recordApproval.policy.name}'. Import it into an Application and profile covered by the same policy.`
          });
        }
      }
    }
    return new Set(deletedRecords.map((deletedRecord) => deletedRecord.id));
  };

  /**
   * Import certificate
   */
  const importCert = async ({
    projectId: projectIdInput,
    projectSlug,
    applicationId,
    pkiCollectionId,
    actor,
    friendlyName,
    certificatePem: rawCertificatePem,
    chainPem: rawChainPem,
    privateKeyPem: rawPrivateKeyPem,
    csr: rawCsr,
    profileId,
    externalMetadata
  }: TImportCertDTO) => {
    const collectionId = pkiCollectionId;
    const certificatePem = normalizePemText(rawCertificatePem);
    const chainPem = rawChainPem ? normalizePemText(rawChainPem) : rawChainPem;
    const privateKeyPem = rawPrivateKeyPem ? normalizePemText(rawPrivateKeyPem) : rawPrivateKeyPem;
    const csr = rawCsr ? normalizePemText(rawCsr) : undefined;

    const resolveProjectId = async (): Promise<string> => {
      if (projectIdInput) return projectIdInput;
      if (projectSlug) {
        const project = await projectDAL.findProjectBySlug(projectSlug, actor.org.id);
        if (!project) throw new NotFoundError({ message: `Project with slug '${projectSlug}' not found` });
        return project.id;
      }
      throw new BadRequestError({ message: "Either projectId or projectSlug is required" });
    };
    const projectId = await resolveProjectId();

    if (applicationId) {
      const application = await pkiApplicationDAL.findById(applicationId);
      if (!application || application.projectId !== projectId) {
        throw new NotFoundError({ message: `Application with id '${applicationId}' not found.` });
      }

      const permission = await applicationPermissionService.getApplicationPermission({
        actor,
        projectId,
        applicationId
      });

      permission.assert({
        action: ApplicationCertificatePermissionActions.Import,
        subject: ApplicationPermissionSub.Certificates
      });
    } else {
      const permission = await projectPermissionService.getProjectPermission({
        actor,
        projectId,
        type: ProjectType.CertificateManager
      });

      permission.assert({
        action: ProjectPermissionCertificateActions.Import,
        subject: ProjectPermissionSub.Certificates
      });
    }

    // Check PKI collection
    if (collectionId) {
      const pkiCollection = await pkiCollectionDAL.findById(collectionId);
      if (!pkiCollection) throw new NotFoundError({ message: "PKI collection not found" });
      if (pkiCollection.projectId !== projectId) throw new BadRequestError({ message: "Invalid PKI collection" });
    }

    const linkage = profileId
      ? await $resolveImportLinkage({
          profileId,
          projectId,
          applicationId,
          externalMetadata,
          actor
        })
      : null;

    if (!profileId && externalMetadata) {
      throw new BadRequestError({
        message: "'externalMetadata' can only be set when the certificate is imported into a certificate profile."
      });
    }

    if (csr && !linkage) {
      throw new BadRequestError({
        message:
          "'csr' can only be set when the certificate is imported into a certificate profile, because only a certificate a profile manages can be renewed."
      });
    }

    if (csr && linkage && !linkage.caId) {
      throw new BadRequestError({
        message: `Certificate profile '${linkage.profileName}' is self-signed, and a self-signed certificate can only be renewed with its private key, which a signing request does not carry. Import the private key instead of 'csr'.`
      });
    }

    if (csr && linkage?.caType && !caIssuesFromCsr(linkage.caType)) {
      throw new BadRequestError({
        message: `Certificate profile '${linkage.profileName}' issues from ${CA_TYPE_LABEL[linkage.caType] ?? linkage.caType}, which can't issue a certificate from a signing request. Remove 'csr', or import the certificate into a profile backed by another certificate authority.`
      });
    }

    const leafCert = new x509.X509Certificate(certificatePem);
    assertSignatureAlgorithmsMatch([leafCert]);
    const leafIdentity = {
      serialNumber: leafCert.serialNumber,
      fingerprintSha256: formatFingerprint(
        crypto.nativeCrypto.createHash("sha256").update(Buffer.from(leafCert.rawData)).digest("hex")
      )
    };
    await $assertSerialNumberImportable(leafIdentity, actor.org.id, certificateDAL.primaryNode());
    const reimportCheck = linkage?.caId
      ? {
          caId: linkage.caId,
          projectId,
          applicationId,
          profileId,
          actor
        }
      : null;
    const checkedDeletedRecordIds = reimportCheck
      ? await $assertCanReimportDeletedRecords(leafIdentity, reimportCheck)
      : null;

    // Verify the certificate chain when one is provided
    if (chainPem) {
      const chainCerts = parsePemCertificateChain(chainPem);
      if (!chainCerts) {
        throw new BadRequestError({
          message:
            "The certificate chain contains a block that is not a valid certificate. Paste each certificate in full, including its BEGIN and END lines."
        });
      }

      // Remove leaf cert from the chain if it's present
      if (chainCerts[0]?.equal(leafCert)) {
        chainCerts.splice(0, 1);
      }

      if (chainCerts.length === 0) {
        throw new BadRequestError({
          message: "Certificate chain must contain at least one issuer certificate"
        });
      }

      assertSignatureAlgorithmsMatch(chainCerts);

      // Verify leaf certificate is signed by the first certificate in the chain
      const isLeafVerified = await leafCert.verify({ publicKey: chainCerts[0].publicKey }).catch(() => false);
      if (!isLeafVerified) {
        throw new BadRequestError({ message: "Leaf certificate verification against chain failed" });
      }

      // Verify the entire chain of trust
      const verificationPromises = chainCerts.slice(0, -1).map(async (currentCert, index) => {
        const issuerCert = chainCerts[index + 1];
        return currentCert.verify({ publicKey: issuerCert.publicKey }).catch(() => false);
      });

      const verificationResults = await Promise.all(verificationPromises);

      if (verificationResults.some((result) => !result)) {
        throw new BadRequestError({
          message: "Certificate chain verification failed: broken trust chain"
        });
      }
    }

    const leafPublicKeySpki = Buffer.from(leafCert.publicKey.rawData);
    const compositeCombination = findCompositeCombinationForSpki(leafPublicKeySpki);
    if (compositeCombination) {
      try {
        splitCompositePublicKeySpki(compositeCombination, leafPublicKeySpki);
      } catch {
        throw new BadRequestError({
          message: `The certificate's ${compositeCombination.algorithm} public key is malformed. Import a certificate with a valid composite key.`
        });
      }
    }

    if (privateKeyPem && compositeCombination) {
      let compositeSigners;
      try {
        const privateKeyBlocks = x509.PemConverter.decodeWithHeaders(privateKeyPem);
        if (
          privateKeyBlocks.length !== 1 ||
          privateKeyBlocks[0].type !== "PRIVATE KEY" ||
          privateKeyPem.replace(/\s+/g, "") !==
            x509.PemConverter.encode(privateKeyBlocks[0].rawData, "PRIVATE KEY").replace(/\s+/g, "")
        ) {
          throw new Error("Expected one PRIVATE KEY block");
        }
        compositeSigners = importCompositePrivateKey(compositeCombination, Buffer.from(privateKeyBlocks[0].rawData));
      } catch {
        throw new BadRequestError({
          message: `Invalid private key. Provide the certificate's unencrypted ${compositeCombination.algorithm} private key as one PKCS#8 PEM block (-----BEGIN PRIVATE KEY-----).`
        });
      }
      if (
        !compositeSigners ||
        !(await doesCompositePrivateKeyMatch(compositeCombination, compositeSigners, leafPublicKeySpki))
      ) {
        throw new BadRequestError({ message: "Private key does not match certificate" });
      }
    }

    // Verify private key matches the certificate when one is provided
    if (privateKeyPem && !compositeCombination) {
      let privateKey;
      try {
        privateKey = crypto.nativeCrypto.createPrivateKey(privateKeyPem);
      } catch (err) {
        throw new BadRequestError({
          message: "Invalid private key. Provide an unencrypted private key in PEM format."
        });
      }

      try {
        const message = Buffer.from(Buffer.alloc(32));
        const publicKey = crypto.nativeCrypto.createPublicKey(certificatePem);
        const signature = crypto.nativeCrypto.sign(null, message, privateKey);
        const isValid = crypto.nativeCrypto.verify(null, message, publicKey, signature);

        if (!isValid) {
          throw new BadRequestError({ message: "Private key does not match certificate" });
        }
      } catch (err) {
        if (err instanceof BadRequestError) {
          throw err;
        }
        throw new BadRequestError({ message: "Error verifying private key against certificate" });
      }
    }

    // Get certificate attributes
    const commonName = Array.from(leafCert.subjectName.getField("CN")?.values() || [])[0] || "";

    let altNames: undefined | string;
    const sanExtension = leafCert.extensions.find((ext) => ext.type === "2.5.29.17");
    if (sanExtension) {
      const sanNames = new x509.GeneralNames(sanExtension.value);
      altNames = sanNames.items.map((name) => name.value).join(", ");
    }

    const { serialNumber, notBefore, notAfter } = leafCert;

    const keyUsagesExt = leafCert.getExtension("2.5.29.15") as x509.KeyUsagesExtension;

    let keyUsages: CertKeyUsage[] = [];
    if (keyUsagesExt) {
      keyUsages = Object.values(CertKeyUsage).filter(
        // eslint-disable-next-line no-bitwise
        (keyUsage) => (x509.KeyUsageFlags[keyUsage] & keyUsagesExt.usages) !== 0
      );
    }

    const extKeyUsageExt = leafCert.getExtension("2.5.29.37") as x509.ExtendedKeyUsageExtension;
    let extendedKeyUsages: CertExtendedKeyUsage[] = [];
    if (extKeyUsageExt) {
      extendedKeyUsages = extKeyUsageExt.usages.map((ekuOid) => CertExtendedKeyUsageOIDToName[ekuOid as string]);
    }

    const certificateBuffer = Buffer.from(certificatePem);
    const certificateFields = extractCertificateFields(certificateBuffer);
    const certificateAlgorithms = extractCertificateAlgorithms(certificateBuffer);
    const importedCustomExtensions = parseImportedCustomExtensions(certificateBuffer);

    if (csr && linkage) {
      await assertCsrMatchesCertificate(csr, leafCert);

      // Renewal from the stored CSR runs as a CSR renewal, so refuse here any CSR that renewal would refuse.
      const csrRenewalRequest = keepCertificateFactsInCsrRenewal(
        buildCsrRenewalCertificateRequest({
          csr,
          attributes: { ttl: certificateSpanToTtl(leafCert.notBefore, leafCert.notAfter) }
        }),
        {
          signatureAlgorithm: certificateAlgorithms.signatureAlgorithm,
          ...resolveRenewalUsages(
            { exists: false, keyUsages: null, extendedKeyUsages: null },
            { keyUsages, extendedKeyUsages }
          )
        }
      );
      const csrValidation = await certificatePolicyService.validateCertificateRequest(
        linkage.policyId,
        csrRenewalRequest,
        { encodedNames: extractCsrEncodedNames(csr) }
      );
      if (!csrValidation.isValid) {
        const violations = csrValidation.errors.map((error) => `- ${error}`).join("\n");
        throw new BadRequestError({
          message: `This certificate signing request can't be used to renew the certificate, because it does not satisfy the policy of certificate profile '${linkage.profileName}':\n${violations}\nSupply a CSR the policy allows, or import the certificate without one.`
        });
      }
    }

    const providerMetadata = await linkage?.verifyCertificate({
      certificatePem,
      leafCert,
      serialNumber,
      commonName,
      altNames,
      keyUsages,
      extendedKeyUsages,
      notBefore,
      notAfter,
      fields: certificateFields,
      algorithms: certificateAlgorithms
    });

    // Encrypt certificate for storage
    const certificateManagerKeyId = await kmsDataKeyService.getProjectCertificateKmsKeyId(projectId);
    const kmsEncryptor = await kmsKeyService.encryptWithKmsKey({
      kmsId: certificateManagerKeyId
    });

    const { cipherTextBlob: encryptedCertificate } = await kmsEncryptor({
      plainText: Buffer.from(certificatePem)
    });

    const encryptedPrivateKey = privateKeyPem
      ? (await kmsEncryptor({ plainText: Buffer.from(privateKeyPem) })).cipherTextBlob
      : null;

    const encryptedCertificateChain = chainPem
      ? (await kmsEncryptor({ plainText: Buffer.from(chainPem) })).cipherTextBlob
      : null;

    // Imported certificates count toward the quota, so import is gated like issuance. Before the
    // transaction, since this reads the plan and may run a count.
    // A profile-linked import checks the common name it is stored with, which certificateDAL.create counts,
    // and is a wildcard when any of its common names is.
    const profileImportHasWildcard = linkage
      ? certificateHasWildcard({ commonName: leafCert.subjectName.getField("CN").join(","), altNames })
      : undefined;
    const { quotaOrgId, isNewQuotaKey, isWildcard } = await assertCertificateQuotaForProject({
      projectId,
      commonName: linkage ? (certificateFields.commonName ?? commonName) : commonName,
      altNames,
      hasWildcard: profileImportHasWildcard,
      deps: { projectDAL, licenseService, certManagerService, keyStore }
    });
    if (notAfter > new Date()) {
      await assertCertificatesPerApplicationLimit({
        resourceLimits: await getResourceLimits(licenseService, actor.org.id),
        certificateDAL,
        projectId,
        applicationId,
        profileId
      });
    }

    let renewBeforeDays: number | undefined;
    if (profileId && linkage) {
      const effectiveApiConfig = await resolveEffectiveApiConfig({
        applicationId,
        profileId,
        profileApiConfig: applicationId ? undefined : linkage.profileApiConfig,
        pkiApplicationProfileDAL,
        apiEnrollmentConfigDAL
      });
      const validityDays = Math.max(1, Math.ceil((notAfter.getTime() - notBefore.getTime()) / (24 * 60 * 60 * 1000)));
      renewBeforeDays = calculateFinalRenewBeforeDays({ apiConfig: effectiveApiConfig }, `${validityDays}d`, notAfter);
    }

    const cert = await certificateDAL.transaction(async (tx) => {
      await certificateDAL.lockSerialNumber(serialNumber, tx);
      await $assertSerialNumberImportable(leafIdentity, actor.org.id, tx);
      const [liveRecord] = await certificateDAL.find(
        { $in: { serialNumber: getSerialNumberSpellings(serialNumber) }, deletedAt: null },
        { limit: 1, tx }
      );
      if (liveRecord) throw new BadRequestError({ message: "A certificate with this serial number already exists" });
      if (reimportCheck && checkedDeletedRecordIds) {
        const deletedRecords = await $findDeletedRecordsOnCa(leafIdentity, reimportCheck.caId, tx);
        if (deletedRecords.some((deletedRecord) => !checkedDeletedRecordIds.has(deletedRecord.id))) {
          throw new BadRequestError({
            message: `Certificate with serial number '${serialNumber}' was deleted while it was being imported. Import it again.`
          });
        }
      }

      try {
        const txCert = await certificateDAL.create(
          {
            status: CertStatus.ACTIVE,
            friendlyName: friendlyName || commonName,
            commonName,
            altNames,
            serialNumber,
            notBefore,
            notAfter,
            projectId,
            applicationId: applicationId ?? null,
            profileId: profileId ?? null,
            caId: linkage?.caId ?? null,
            externalMetadata: linkage?.externalMetadata ? { ...linkage.externalMetadata, ...providerMetadata } : null,
            source: CertificateSource.Imported,
            renewBeforeDays,
            keyUsages,
            extendedKeyUsages,
            ...certificateFields,
            // Issuance records these from what it was asked to produce. An imported certificate has
            // no such request, so they come from the certificate itself.
            ...certificateAlgorithms,
            customExtensions: importedCustomExtensions.length ? JSON.stringify(importedCustomExtensions) : null
          },
          tx,
          { hasWildcard: profileImportHasWildcard }
        );

        await certificateBodyDAL.create(
          {
            certId: txCert.id,
            encryptedCertificate,
            encryptedCertificateChain,
            importedCsr: csr ?? null
          },
          tx
        );

        if (encryptedPrivateKey) {
          await certificateSecretDAL.create(
            {
              certId: txCert.id,
              encryptedPrivateKey
            },
            tx
          );
        }

        if (collectionId) {
          await pkiCollectionItemDAL.create(
            {
              pkiCollectionId: collectionId,
              certId: txCert.id
            },
            tx
          );
        }

        return txCert;
      } catch (error) {
        // @ts-expect-error We're expecting a database error
        // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
        if (error?.error?.code === "23505") {
          throw new BadRequestError({ message: "A certificate with this serial number already exists" });
        }
        throw error;
      }
    });

    if (isNewQuotaKey) await recordNewCertificateQuotaKey(quotaOrgId, { keyStore }, isWildcard);

    usageMeteringService.emit(actor.org.id, Meter.ActiveCerts);
    usageMeteringService.emit(actor.org.id, Meter.WildcardCerts);

    if (cert.id && cert.applicationId) {
      await queueCertificateFilterReconcile(cert.id, cert.applicationId, pkiSyncQueue);
    }

    return {
      certificate: certificatePem,
      certificateChain: chainPem,
      privateKey: privateKeyPem,
      serialNumber,
      cert,
      applicationName: await $resolveApplicationName(cert.applicationId),
      profileName: linkage?.profileName ?? null,
      caName: linkage?.caName ?? null
    };
  };

  /**
   * Return certificate body and certificate chain for certificate with
   * serial number [serialNumber]
   */
  const getCertBundle = async ({ id, serialNumber, actor }: TGetCertBundleDTO) => {
    const cert = id
      ? await certificateDAL.findById(id)
      : await certificateDAL.findBySerialNumberInOrg({ orgId: actor.org.id, serialNumber });
    if (!cert) {
      throw certificateNotFoundError({ id, serialNumber });
    }
    await $assertCertInActorOrg(cert, actor.org.id, { id, serialNumber });

    const permission = await projectPermissionService.getProjectPermission({
      actor,
      projectId: cert.projectId,
      type: ProjectType.CertificateManager
    });

    const metadataRows = await resourceMetadataDAL.find({ certificateId: cert.id });
    const certMetadata = metadataRows.map(({ key, value }) => ({ key, value: value || "" }));

    const certSubject = {
      commonName: cert.commonName,
      altNames: cert.altNames?.split(",").map((s) => s.trim()),
      serialNumber: cert.serialNumber,
      friendlyName: cert.friendlyName,
      status: cert.status,
      metadata: certMetadata
    };
    if (
      !permission.can({
        action: ProjectPermissionCertificateActions.Read,
        subject: ProjectPermissionSub.Certificates,
        fields: certSubject
      })
    ) {
      const allowedByApplication = await $canActOnCertViaApplication(
        cert,
        ApplicationCertificatePermissionActions.Read,
        actor
      );
      if (!allowedByApplication) {
        permission.assert({
          action: ProjectPermissionCertificateActions.Read,
          subject: ProjectPermissionSub.Certificates,
          fields: certSubject
        });
      }
    }
    if (cert.applicationId) {
      const allowedByApplication = await $canActOnCertViaApplication(
        cert,
        ApplicationCertificatePermissionActions.ReadPrivateKey,
        actor
      );
      if (!allowedByApplication) {
        throw new ForbiddenRequestError({
          message: "You don't have permission to read this certificate's private key"
        });
      }
    } else {
      permission.assert({
        action: ProjectPermissionCertificateActions.ReadPrivateKey,
        subject: ProjectPermissionSub.Certificates,
        fields: certSubject
      });
    }

    assertCertificateMaterialAvailable(cert);

    const certBody = await certificateBodyDAL.findOne({ certId: cert.id });

    if (!certBody) {
      throw new NotFoundError({ message: "Certificate body not found" });
    }

    if (!certBody.encryptedCertificate) {
      throw new BadRequestError({ message: "Certificate data not available" });
    }

    const certificateManagerKeyId = await kmsDataKeyService.getProjectCertificateKmsKeyId(cert.projectId);

    const kmsDecryptor = await kmsKeyService.decryptWithKmsKey({
      kmsId: certificateManagerKeyId
    });
    const decryptedCert = await kmsDecryptor({
      cipherTextBlob: certBody.encryptedCertificate
    });

    const certObj = new x509.X509Certificate(decryptedCert);
    const certificate = certObj.toString("pem");

    let certificateChain = null;

    // On newer certs the certBody.encryptedCertificateChain column will always exist.
    // Older certs will have a caCertId which will be used as a fallback mechanism for structuring the chain.
    if (certBody.encryptedCertificateChain) {
      const decryptedCertChain = await kmsDecryptor({
        cipherTextBlob: certBody.encryptedCertificateChain
      });
      certificateChain = decryptedCertChain.toString();
    } else if (cert.caCertId) {
      const { caCert, caCertChain } = await getCaCertChain({
        caCertId: cert.caCertId,
        certificateAuthorityDAL,
        certificateAuthorityCertDAL,
        kmsDataKeyService,
        kmsKeyService
      });

      certificateChain = `${caCert}\n${caCertChain}`.trim();
    }

    let privateKey: string | null = null;
    try {
      const { certPrivateKey } = await getCertificateCredentials({
        certId: cert.id,
        projectId: cert.projectId,
        certificateSecretDAL,
        kmsDataKeyService,
        kmsKeyService
      });
      privateKey = certPrivateKey;
    } catch (e) {
      // Skip NotFound errors but throw all others
      if (!(e instanceof NotFoundError)) {
        throw e;
      }
    }

    return {
      certificate,
      certificateChain,
      privateKey,
      serialNumber: cert.serialNumber,
      cert,
      applicationName: await $resolveApplicationName(cert.applicationId)
    };
  };

  const getCertPkcs12 = async ({ id, serialNumber, password, alias, actor }: TGetCertPkcs12DTO) => {
    const passwordCheck = Pkcs12PasswordSchema.safeParse(password);
    if (!passwordCheck.success) {
      throw new BadRequestError({
        message: `Invalid keystore password: ${passwordCheck.error.issues.map((issue) => issue.message).join(", ")}`
      });
    }

    if (!alias || alias.trim() === "") {
      throw new BadRequestError({ message: "Alias is required for PKCS12 keystore generation" });
    }
    const cert = id
      ? await certificateDAL.findById(id)
      : await certificateDAL.findBySerialNumberInOrg({ orgId: actor.org.id, serialNumber });
    if (!cert) {
      throw certificateNotFoundError({ id, serialNumber });
    }
    await $assertCertInActorOrg(cert, actor.org.id, { id, serialNumber });

    const permission = await projectPermissionService.getProjectPermission({
      actor,
      projectId: cert.projectId,
      type: ProjectType.CertificateManager
    });

    const metadataRows = await resourceMetadataDAL.find({ certificateId: cert.id });
    const certMetadata = metadataRows.map(({ key, value }) => ({ key, value: value || "" }));

    const certSubject = {
      commonName: cert.commonName,
      altNames: cert.altNames?.split(",").map((s) => s.trim()),
      serialNumber: cert.serialNumber,
      friendlyName: cert.friendlyName,
      status: cert.status,
      metadata: certMetadata
    };
    if (cert.applicationId) {
      const allowedByApplication = await $canActOnCertViaApplication(
        cert,
        ApplicationCertificatePermissionActions.ReadPrivateKey,
        actor
      );
      if (!allowedByApplication) {
        throw new ForbiddenRequestError({
          message: "You don't have permission to read this certificate's private key"
        });
      }
    } else {
      permission.assert({
        action: ProjectPermissionCertificateActions.ReadPrivateKey,
        subject: ProjectPermissionSub.Certificates,
        fields: certSubject
      });
    }

    assertCertificateMaterialAvailable(cert);

    // Get certificate bundle (certificate, chain, private key)
    const { certificate, certificateChain, privateKey } = await getCertBundle({
      id: cert.id,
      actor
    });

    if (!privateKey) {
      throw new BadRequestError({ message: "Certificate private key is required for PKCS12 export" });
    }

    if (containsCompositeCertificate(certificate, certificateChain)) {
      throw new BadRequestError({
        message:
          "Infisical exports certificates with a composite certificate anywhere in their chain as PEM only, and this certificate or its chain has one. Use PEM format instead."
      });
    }

    const pkcs12Data = await generatePkcs12FromCertificate({
      certificate,
      certificateChain: certificateChain || "",
      privateKey,
      password,
      alias
    });

    return {
      pkcs12Data,
      cert,
      applicationName: await $resolveApplicationName(cert.applicationId)
    };
  };

  const assignCertificateToApplication = async ({
    certificateId,
    applicationId,
    actor
  }: TAssignCertToApplicationDTO) => {
    const cert = await certificateDAL.findById(certificateId);
    if (!cert) {
      throw certificateNotFoundError({ id: certificateId });
    }
    await $assertCertInActorOrg(cert, actor.org.id, { id: certificateId });

    if (cert.applicationId) {
      throw new BadRequestError({
        message: "This certificate is already assigned to an Application and cannot be moved."
      });
    }

    const application = await pkiApplicationDAL.findById(applicationId);
    if (!application || application.projectId !== cert.projectId) {
      throw new NotFoundError({ message: `Application with ID '${applicationId}' not found in this organization.` });
    }

    const permission = await projectPermissionService.getProjectPermission({
      actor,
      projectId: cert.projectId,
      type: ProjectType.CertificateManager
    });
    if (!permission.hasRole({ slug: ProjectMembershipRole.Admin })) {
      throw new ForbiddenRequestError({
        message: "Only project admins can assign certificates to an Application."
      });
    }

    if (isLiveCertificate(cert)) {
      await assertCertificatesPerApplicationLimit({
        resourceLimits: await getResourceLimits(licenseService, actor.org.id),
        certificateDAL,
        projectId: cert.projectId,
        applicationId
      });
    }

    const updatedCert = await certificateDAL.transaction(async (tx) => {
      const lockedCert = await certificateDAL.findByIdForUpdate(cert.id, tx);
      if (!lockedCert) {
        throw new NotFoundError({ message: `Certificate with id '${certificateId}' not found.` });
      }
      assertCertificateNotDeleted(lockedCert);
      if (lockedCert.applicationId) {
        throw new BadRequestError({
          message: "This certificate is already assigned to an Application and cannot be moved."
        });
      }
      return certificateDAL.updateById(cert.id, { applicationId }, tx);
    });

    await queueCertificateFilterReconcile(cert.id, applicationId, pkiSyncQueue);

    return { certificate: updatedCert, application };
  };

  return {
    getCert,
    getCertPrivateKey,
    deleteCert,
    revokeCert,
    revokeApprovedCertificate,
    deleteApprovedCertificate,
    revokeCertAsPlatform,
    rebuildCrlsAfterPlatformRevocations,
    revokeOwnedCertificate,
    completeOwnedCertificateRevocation,
    getCertBody,
    importCert,
    getCertBundle,
    getCertPkcs12,
    assignCertificateToApplication
  };
};
