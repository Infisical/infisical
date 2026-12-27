import { randomUUID } from "crypto";
import { Knex } from "knex";

import { TCertificates, ProjectType } from "@app/db/schemas";
import {
  TCertManagerService,
  ApplicationCertificatePermissionActions,
  ApplicationPermissionSub,
  TApplicationPermissionService
} from "@app/domains/certificates/cert-manager/ce/module";
import { TKmsDataKeyService, TKmsKeyService } from "@app/domains/platform/kms-core/ce/module";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
import { TIdentityService } from "@app/domains/platform/machine-identities/ce/module";
import {
  ProjectPermissionCertificateActions,
  ProjectPermissionCertificateProfileActions,
  ProjectPermissionSub,
  TProjectPermissionService
} from "@app/domains/platform/projects/ce/module";
import {
  AuditLogInfo,
  EventType,
  TAuditLogServiceFactory,
  TCreateAuditLogDTO
} from "@app/ee/services/audit-log/audit-log-types";
import { TPkiAcmeAccountDALFactory } from "@app/ee/services/pki-acme/pki-acme-account-dal";
import { TKeyStoreFactory } from "@app/keystore/keystore";
import { ActorType, PROTOCOL_ENROLLMENT_ACTORS } from "@app/lib/auth/actor-types";
import { extractAlgorithmsFromCSR, parseCsr } from "@app/lib/certificates/csr";
import { BadRequestError, ForbiddenRequestError, NotFoundError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";
import { requestMemoKeys } from "@app/lib/request-context/memo-keys";
import { requestMemoize } from "@app/lib/request-context/request-memoizer";
import { getResourceLimits } from "@app/lib/resource-limits";
import { TApprovalPolicyDALFactory } from "@app/services/approval-policy/approval-policy-dal";
import { CertRequestPolicyOperation } from "@app/services/approval-policy/approval-policy-enums";
import { TApprovalPolicyServiceFactory } from "@app/services/approval-policy/approval-policy-service";
import { validateAcmIssuanceInputs } from "@app/services/certificate-authority/aws-acm-public-ca/aws-acm-public-ca-certificate-authority-fns";
import { validateAwsPcaCaIssuanceInputs } from "@app/services/certificate-authority/aws-pca/aws-pca-certificate-authority-validators";
import type { TCaKeySourceServiceFactory } from "@app/services/certificate-authority/ca-key-source/ca-key-source-service";
import { TCertificateAuthorityDALFactory } from "@app/services/certificate-authority/certificate-authority-dal";
import { CaType } from "@app/services/certificate-authority/certificate-authority-enums";
import { assertCaInProfileProject } from "@app/services/certificate-authority/certificate-authority-fns";
import {
  assertCaSupportsCustomExtensions,
  caAllowsOrderWithoutTtl,
  caSignsCsrAsSent,
  caUsesExternalIssuanceQueue
} from "@app/services/certificate-authority/certificate-authority-maps";
import { TInternalCertificateAuthorityServiceFactory } from "@app/services/certificate-authority/internal/internal-certificate-authority-service";
import { certificateNotFoundError } from "@app/services/certificate-common/certificate-errors";
import {
  recordCertificateIssuanceFailure,
  tagErrorWithCertificateRequest
} from "@app/services/certificate-common/certificate-issuance-audit-fns";
import {
  assertPendingCertificateRequestsLimit,
  recordNewCertificateQuotaKey,
  replacesLiveCertificate
} from "@app/services/certificate-common/certificate-quota-fns";
import { assertPkiResourceInActorOrg } from "@app/services/certificate-common/pki-org-scope-fns";
import {
  describePolicyViolations,
  findMissingPolicyAlgorithmViolations
} from "@app/services/certificate-policy/certificate-policy-fns";
import { TCertificatePolicyServiceFactory } from "@app/services/certificate-policy/certificate-policy-service";
import { TCertificateProfileDALFactory } from "@app/services/certificate-profile/certificate-profile-dal";
import {
  certificateProfileNotFoundError,
  enrollmentTypeMismatchError,
  profileHasNoCaError,
  selfSignedProfileCannotSignCsrError
} from "@app/services/certificate-profile/certificate-profile-errors";
import type { TCertificateProfileServiceFactory } from "@app/services/certificate-profile/certificate-profile-service";
import {
  ENROLLMENT_TYPE_NAME_MAP,
  EnrollmentType,
  ISSUER_NAMED_ENROLLMENT_TYPES,
  IssuerType,
  RENEWAL_LINKED_ENROLLMENT_TYPES
} from "@app/services/certificate-profile/certificate-profile-types";
import {
  CertificateApplicationAlertEvent,
  TCertificateAlertEventEmitter,
  TCertificateAlertEventInput
} from "@app/services/certificate/certificate-alert-events";
import { TCertificateBodyDALFactory } from "@app/services/certificate/certificate-body-dal";
import { TCertificateDALFactory } from "@app/services/certificate/certificate-dal";
import {
  assertCertificateNotDeleted,
  assertCertificateNotRevoked,
  getRenewedCertificateName
} from "@app/services/certificate/certificate-fns";
import { TCertificateSecretDALFactory } from "@app/services/certificate/certificate-secret-dal";
import { CertKeyAlgorithm, CertSignatureAlgorithm } from "@app/services/certificate/certificate-types";
import { TApiEnrollmentConfigDALFactory } from "@app/services/enrollment-config/api-enrollment-config-dal";
import { TPkiAlertV2QueueServiceFactory } from "@app/services/pki-alert-v2/pki-alert-v2-queue";
import { PkiAlertEventType } from "@app/services/pki-alert-v2/pki-alert-v2-types";
import {
  linkRenewedCertificateWithSyncsAndMetadata,
  queueCertificateFilterReconcile,
  syncRenewedCertificate,
  TRenewedCertificateSyncDAL
} from "@app/services/pki-sync/pki-sync-utils";
import { TProjectDALFactory } from "@app/services/project/project-dal";
import { TTelemetryServiceFactory } from "@app/services/telemetry/telemetry-service";
import { TUserDALFactory } from "@app/services/user/user-dal";

import {
  CertificateIssuanceOperation,
  CertKeyUsageType,
  CertPolicyState,
  CUSTOM_EXTENSIONS_WITH_CSR_ERROR_MESSAGE
} from "../certificate-common/certificate-constants";
import {
  assertCsrKeyIssuable,
  extractCertificateRequestFromCSR,
  extractCsrEncodedNames
} from "../certificate-common/certificate-csr-utils";
import { assertAwsPcaCustomExtensionLimit } from "../certificate-common/certificate-extension-fns";
import {
  toAsciiDomainComponents,
  toAsciiNameFields,
  toAsciiSans,
  withAsciiDomainComponents
} from "../certificate-common/certificate-idn-fns";
import {
  assertCaKeyCanSignWithAlgorithm,
  assertSelfSignedSignatureMatchesKey,
  resolveIssuedKeyAlgorithm,
  calculateFinalRenewBeforeDays,
  extractCertificateFromBuffer,
  getEffectiveAlgorithms,
  resolveCsrSigningAlgorithm,
  resolveEffectiveApiConfig,
  validateAlgorithmCompatibility,
  validateCaSupport
} from "../certificate-common/certificate-issuance-utils";
import {
  assertCanEditCertificate,
  assertCanEditCertificateResult,
  flatActorOfCaller,
  TCertificateIssuanceCaller
} from "../certificate-common/certificate-permission-fns";
import { reportCertificateIssued } from "../certificate-common/certificate-telemetry-fns";
import {
  assertKeyIssuable,
  bufferToString,
  buildCertificateSubjectFromTemplate,
  buildSubjectAlternativeNamesFromTemplate,
  convertExtendedKeyUsageArrayToLegacy,
  convertKeyUsageArrayToLegacy,
  findCompositeCaSignatureAlgorithm,
  mapEnumsForValidation,
  normalizeDateForApi,
  removeRootCaFromChain,
  validateCertificateRequestLicense
} from "../certificate-common/certificate-utils";
import { TCertificateRequest } from "../certificate-policy/certificate-policy-types";
import {
  assertNoRenewalAwaitingApproval,
  holdCertificateRequestForApproval,
  matchCertificateRequestApprovalPolicy
} from "../certificate-request/certificate-request-approval-fns";
import { TCertificateRequestDALFactory } from "../certificate-request/certificate-request-dal";
import {
  attachCertificateToPendingRequest,
  markPendingRequestFailed
} from "../certificate-request/certificate-request-fns";
import { TCertificateRequestServiceFactory } from "../certificate-request/certificate-request-service";
import { CertificateRequestStatus } from "../certificate-request/certificate-request-types";
import { TCertificateSyncDALFactory } from "../certificate-sync/certificate-sync-dal";
import { TPkiApplicationDALFactory } from "../pki-application/pki-application-dal";
import { TPkiApplicationProfileDALFactory } from "../pki-application/pki-application-profile-dal";
import { TPkiSyncDALFactory } from "../pki-sync/pki-sync-dal";
import { TPkiSyncQueueFactory } from "../pki-sync/pki-sync-queue";
import { TResourceMetadataDALFactory } from "../resource-metadata/resource-metadata-dal";
import {
  insertMetadataForCertificate,
  insertMetadataForCertificateRequest
} from "../resource-metadata/resource-metadata-fns";
import { certificateRenewalServiceFactory } from "./certificate-renewal-service";
import { persistSelfSignedCertificate, prepareSelfSignedCertificate } from "./certificate-self-signed-fns";
import {
  applyCommonNameDefaultSan,
  applyIssuerNameOverride,
  applyProfileDefaults,
  buildIssuanceSubject,
  describeExternalCaValidityRetry,
  getFixedDefaultSubjectAltNames,
  resolveEffectiveTtl,
  resolveSignedAltNameEntries,
  toCommonNameDefaults,
  validateExternalCaIssuanceInputs
} from "./certificate-v3-fns";
import {
  TCertificateIssuanceResponse,
  TIssueCertificateFromProfileDTO,
  TOrderCertificateFromProfileDTO,
  TRequestCertificateDTO,
  TSignCertificateFromProfileDTO,
  TUpdateCertificateDTO,
  TRenewCertificateInput
} from "./certificate-v3-types";

type TCertificateV3ServiceFactoryDep = {
  certificateDAL: Pick<
    TCertificateDALFactory,
    | "findOne"
    | "findById"
    | "primaryNode"
    | "findByIdForUpdate"
    | "findByIdForShare"
    | "updateById"
    | "transaction"
    | "create"
    | "find"
    | "getRequestEnrollmentTypeByCertId"
    | "getOriginatingRequestByCertId"
    | "hasRenewalAwaitingApproval"
    | "canRenewFromCsr"
    | "countByApplication"
    | "countByProfileWithoutApplication"
  >;
  certificateBodyDAL: Pick<TCertificateBodyDALFactory, "create" | "findOne">;
  certificateSecretDAL: Pick<TCertificateSecretDALFactory, "findOne" | "create">;
  certificateAuthorityDAL: Pick<
    TCertificateAuthorityDALFactory,
    "findByIdWithAssociatedCa" | "create" | "transaction" | "updateById" | "findWithAssociatedCa" | "findById"
  >;
  certificateProfileDAL: Pick<TCertificateProfileDALFactory, "findByIdWithConfigs" | "findById">;
  certificateProfileService: Pick<TCertificateProfileServiceFactory, "getProfileById">;
  acmeAccountDAL: Pick<TPkiAcmeAccountDALFactory, "findById">;
  certificatePolicyService: Pick<
    TCertificatePolicyServiceFactory,
    "validateCertificateRequest" | "validateRequestAgainstPolicy" | "getPolicyById"
  >;
  internalCaService: Pick<TInternalCertificateAuthorityServiceFactory, "signCertFromCa" | "issueCertFromCa">;
  caKeySourceService: Pick<TCaKeySourceServiceFactory, "getRequiredSignatureAlgorithm">;
  projectPermissionService: TProjectPermissionService;
  applicationPermissionService: TApplicationPermissionService;
  certificateSyncDAL: TRenewedCertificateSyncDAL & Pick<TCertificateSyncDALFactory, "primaryNode">;
  pkiSyncDAL: Pick<TPkiSyncDALFactory, "find">;
  pkiSyncQueue: Pick<TPkiSyncQueueFactory, "queuePkiSyncSyncCertificatesById" | "queuePkiSyncLinkMatchingCertificates">;
  kmsDataKeyService: TKmsDataKeyService;
  kmsKeyService: TKmsKeyService;
  projectDAL: TProjectDALFactory;
  certificateIssuanceQueue: Pick<
    import("../certificate-authority/certificate-issuance-queue").TCertificateIssuanceQueueFactory,
    "queueCertificateIssuance"
  >;
  certificateRequestService: Pick<TCertificateRequestServiceFactory, "createCertificateRequest">;
  approvalPolicyDAL: Pick<TApprovalPolicyDALFactory, "findByProjectId" | "findStepsByPolicyId">;
  certificateRequestDAL: Pick<
    TCertificateRequestDALFactory,
    | "updateById"
    | "findById"
    | "create"
    | "transaction"
    | "attachCertificate"
    | "transitionFromPending"
    | "countPendingInOrgTree"
  >;
  userDAL: Pick<TUserDALFactory, "findById">;
  machineIdentityService: Pick<TIdentityService, "findById">;
  approvalPolicyService: Pick<TApprovalPolicyServiceFactory, "createRequestFromPolicy" | "matchPolicy">;
  resourceMetadataDAL: Pick<TResourceMetadataDALFactory, "insertMany" | "delete" | "find">;
  pkiAlertV2Queue?: Pick<TPkiAlertV2QueueServiceFactory, "queueCertificateEvent">;
  certificateAlertEventEmitter: Pick<TCertificateAlertEventEmitter, "emit">;
  pkiApplicationProfileDAL: Pick<
    TPkiApplicationProfileDALFactory,
    "findAllByProfileId" | "findOneByApplicationAndProfile"
  >;
  pkiApplicationDAL: Pick<TPkiApplicationDALFactory, "findById">;
  apiEnrollmentConfigDAL: Pick<TApiEnrollmentConfigDALFactory, "findById">;
  licenseService: TLicenseService;
  certManagerService: TCertManagerService;
  keyStore: Pick<TKeyStoreFactory, "getItem" | "setItemWithExpiry" | "deleteItem">;
  telemetryService: Pick<TTelemetryServiceFactory, "sendPostHogEvents">;
  auditLogService: Pick<TAuditLogServiceFactory, "createCollapsedAuditLog">;
};

export type TCertificateV3ServiceFactory = ReturnType<typeof certificateV3ServiceFactory>;

const validateProfileAndPermissions = async ({
  profileId,
  caller,
  certificateProfileDAL,
  acmeAccountDAL,
  projectPermissionService,
  applicationPermissionService,
  requiredEnrollmentType,
  applicationId
}: {
  profileId: string;
  caller: TCertificateIssuanceCaller;
  certificateProfileDAL: Pick<TCertificateProfileDALFactory, "findByIdWithConfigs">;
  acmeAccountDAL: Pick<TPkiAcmeAccountDALFactory, "findById">;
  projectPermissionService: TProjectPermissionService;
  applicationPermissionService: TApplicationPermissionService;
  requiredEnrollmentType: EnrollmentType;
  applicationId?: string;
}) => {
  const profile = await certificateProfileDAL.findByIdWithConfigs(profileId);
  if (!profile) {
    throw certificateProfileNotFoundError(profileId);
  }

  // The enrollment type is checked after authorization so the error does not reveal a profile's
  // configuration to a caller who cannot use it.
  const assertEnrollmentType = () => {
    if (!applicationId && profile.enrollmentType !== requiredEnrollmentType) {
      throw enrollmentTypeMismatchError(profile.enrollmentType, requiredEnrollmentType);
    }
    return profile;
  };

  if (caller.enrollment) {
    // EST, SCEP and MS autoenrollment already matched the client to the profile.
    if (PROTOCOL_ENROLLMENT_ACTORS.has(caller.enrollment.type)) {
      return assertEnrollmentType();
    }

    if (requiredEnrollmentType !== EnrollmentType.ACME) {
      throw new BadRequestError({ message: "Invalid actor provided" });
    }

    const account = await acmeAccountDAL.findById(caller.enrollment.id);
    if (!account) {
      throw new NotFoundError({ message: "ACME account not found" });
    }
    if (account.profileId !== profile.id) {
      throw new ForbiddenRequestError({
        message: "ACME account is not associated with this profile"
      });
    }
    return assertEnrollmentType();
  }

  const { type: principalType } = caller.actor.principal;
  if (
    (principalType === ActorType.USER || principalType === ActorType.IDENTITY) &&
    profile.project?.orgId !== caller.actor.org.id
  ) {
    throw certificateProfileNotFoundError(profileId);
  }

  if (applicationId) {
    const permission = await applicationPermissionService.getApplicationPermission({
      actor: caller.actor,
      projectId: profile.projectId,
      applicationId
    });

    permission.assert({
      action: ProjectPermissionCertificateProfileActions.IssueCert,
      subject: ProjectPermissionSub.CertificateProfiles
    });
    return assertEnrollmentType();
  }

  const permission = await projectPermissionService.getProjectPermission({
    actor: caller.actor,
    projectId: profile.projectId,
    type: ProjectType.CertificateManager
  });

  permission.assert({
    action: ProjectPermissionCertificateProfileActions.IssueCert,
    subject: ProjectPermissionSub.CertificateProfiles,
    fields: { slug: profile.slug }
  });

  return assertEnrollmentType();
};

// Builds the certificate permission fields from a persisted certificate record so the private-key
// read permission is evaluated against the same fields the certificate read paths use. Includes every
// field the certificate permission conditions support, so attribute-scoped grants match consistently.
const buildCertificateReadPrivateKeyFields = (
  certRecord: {
    commonName?: string | null;
    altNames?: string | null;
    serialNumber?: string | null;
    friendlyName?: string | null;
    status?: string | null;
  },
  metadata?: { key: string; value: string }[]
) => ({
  commonName: certRecord.commonName ?? undefined,
  altNames: certRecord.altNames ? certRecord.altNames.split(",").map((san) => san.trim()) : undefined,
  serialNumber: certRecord.serialNumber ?? undefined,
  friendlyName: certRecord.friendlyName ?? undefined,
  status: certRecord.status ?? undefined,
  metadata
});

export const certificateV3ServiceFactory = ({
  certificateDAL,
  certificateBodyDAL,
  certificateSecretDAL,
  certificateAuthorityDAL,
  certificateProfileDAL,
  certificateProfileService,
  acmeAccountDAL,
  certificatePolicyService,
  internalCaService,
  caKeySourceService,
  projectPermissionService,
  applicationPermissionService,
  certificateSyncDAL,
  pkiSyncDAL,
  pkiSyncQueue,
  kmsDataKeyService,
  kmsKeyService,
  projectDAL,
  certificateIssuanceQueue,
  certificateRequestService,
  approvalPolicyDAL,
  certificateRequestDAL,
  userDAL,
  machineIdentityService,
  approvalPolicyService,
  resourceMetadataDAL,
  pkiAlertV2Queue,
  certificateAlertEventEmitter,
  pkiApplicationProfileDAL,
  pkiApplicationDAL,
  apiEnrollmentConfigDAL,
  licenseService,
  certManagerService,
  keyStore,
  telemetryService,
  auditLogService
}: TCertificateV3ServiceFactoryDep) => {
  const $quotaDeps = { projectDAL, licenseService, certManagerService, keyStore };

  const $emitIssuanceAlert = (input: Omit<TCertificateAlertEventInput, "eventType">, tx: Knex) =>
    certificateAlertEventEmitter.emit({ ...input, eventType: CertificateApplicationAlertEvent.Issuance }, tx);

  // Called once the certificate row exists, never at the check.
  const $recordQuotaUsage = async (usage?: { orgId: string; isNewQuotaKey: boolean; isWildcard: boolean }) => {
    if (usage?.isNewQuotaKey) await recordNewCertificateQuotaKey(usage.orgId, { keyStore }, usage.isWildcard);
  };
  const $reportCertificateIssued = async ({
    orgId,
    projectId,
    profileId,
    applicationId,
    enrollmentType,
    operation,
    actor,
    actorId
  }: {
    orgId?: string;
    projectId: string;
    profileId?: string | null;
    applicationId?: string | null;
    enrollmentType: EnrollmentType;
    operation: CertificateIssuanceOperation;
    actor?: ActorType;
    actorId?: string;
  }) => {
    let distinctId: string | undefined;
    try {
      if (actor === ActorType.USER && actorId) {
        const user = await requestMemoize(requestMemoKeys.userFindById(actorId), () => userDAL.findById(actorId));
        distinctId = user?.username ?? user?.email;
      } else if (actor === ActorType.IDENTITY && actorId) {
        distinctId = `identity-${actorId}`;
      }
    } catch (error) {
      logger.debug({ error }, "Failed to resolve distinctId for certificate issuance telemetry");
    }

    await reportCertificateIssued({
      telemetryService,
      projectDAL,
      orgId,
      projectId,
      profileId,
      applicationId,
      enrollmentType,
      operation,
      distinctId
    });
  };

  const $resolveApplicationIdForProfile = async (
    profile: {
      id: string;
      projectId: string;
      apiConfigId?: string | null;
      estConfigId?: string | null;
      acmeConfigId?: string | null;
      scepConfigId?: string | null;
    },
    explicit: string | undefined,
    caller?: TCertificateIssuanceCaller,
    requiredEnrollmentType?: EnrollmentType
  ): Promise<string | undefined> => {
    const junctions = await pkiApplicationProfileDAL.findAllByProfileId(profile.id);

    if (explicit) {
      const junction = junctions.find((j) => j.applicationId === explicit);
      if (!junction) {
        throw new BadRequestError({
          message: "This profile is not attached to the specified Application."
        });
      }

      if (requiredEnrollmentType) {
        let junctionConfigId: string | null | undefined;
        switch (requiredEnrollmentType) {
          case EnrollmentType.API:
            junctionConfigId = junction.apiConfigId;
            break;
          case EnrollmentType.EST:
            junctionConfigId = junction.estConfigId;
            break;
          case EnrollmentType.ACME:
            junctionConfigId = junction.acmeConfigId;
            break;
          case EnrollmentType.SCEP:
            junctionConfigId = junction.scepConfigId;
            break;
          case EnrollmentType.MICROSOFT_AUTOENROLLMENT:
            junctionConfigId = junction.microsoftAutoenrollmentConfigId;
            break;
          default:
            junctionConfigId = null;
        }
        if (!junctionConfigId) {
          throw new BadRequestError({
            message: `${ENROLLMENT_TYPE_NAME_MAP[requiredEnrollmentType]} enrollment is not configured for this profile on the Application.`
          });
        }
      }

      if (caller?.actor) {
        const permission = await applicationPermissionService.getApplicationPermission({
          actor: caller.actor,
          projectId: profile.projectId,
          applicationId: explicit
        });
        permission.assert({
          action: ApplicationCertificatePermissionActions.Create,
          subject: ApplicationPermissionSub.Certificates
        });
      }

      return explicit;
    }

    const hasProfileLevelEnrollment = Boolean(
      profile.apiConfigId || profile.estConfigId || profile.acmeConfigId || profile.scepConfigId
    );
    if (!hasProfileLevelEnrollment) {
      throw new BadRequestError({
        message: "This profile must be issued through an Application. Attach it to an Application and issue from there."
      });
    }

    return undefined;
  };

  const resolveRequesterInfo = async (
    actor: ActorType,
    actorId: string,
    enrollmentType: EnrollmentType
  ): Promise<{ requesterName: string; requesterEmail: string }> => {
    if (actor === ActorType.USER) {
      const user = await userDAL.findById(actorId);
      if (user) {
        return {
          requesterName: `${user.firstName || ""} ${user.lastName || ""}`.trim() || user.email || "Unknown User",
          requesterEmail: user.email || ""
        };
      }
    } else if (actor === ActorType.IDENTITY) {
      const identity = await requestMemoize(requestMemoKeys.identityFindById(actorId), async () =>
        (await machineIdentityService.findById(actorId))?.toJSON()
      );
      if (identity) {
        return {
          requesterName: identity.name || "Machine Identity",
          requesterEmail: ""
        };
      }
      return { requesterName: "Machine Identity", requesterEmail: "" };
    } else if (actor === ActorType.ACME_ACCOUNT || actor === ActorType.ACME_PROFILE) {
      return { requesterName: "ACME Client", requesterEmail: "" };
    } else if (enrollmentType === EnrollmentType.EST) {
      return { requesterName: "EST Client", requesterEmail: "" };
    } else if (actor === ActorType.SCEP_ACCOUNT) {
      return { requesterName: "SCEP Client", requesterEmail: "" };
    } else if (actor === ActorType.MICROSOFT_AUTOENROLLMENT_ACCOUNT) {
      return { requesterName: "Microsoft Autoenrollment", requesterEmail: "" };
    } else if (actor === ActorType.PLATFORM) {
      return { requesterName: "Automatic Renewal", requesterEmail: "" };
    }
    return { requesterName: "Unknown Client", requesterEmail: "" };
  };

  const $resolveApplicationName = async (applicationId?: string | null) => {
    if (!applicationId) return null;
    const application = await pkiApplicationDAL.findById(applicationId);
    return application?.name ?? null;
  };

  const $recordIssuanceFailure = async ({
    auditLogInfo,
    actorOrgId,
    projectId,
    profileId,
    error,
    metadata
  }: {
    auditLogInfo?: AuditLogInfo;
    actorOrgId: string;
    projectId?: string;
    profileId?: string | null;
    error: unknown;
    metadata: Omit<
      Parameters<typeof recordCertificateIssuanceFailure>[1]["metadata"],
      "certificateProfileId" | "profileName" | "applicationName" | "caName"
    >;
  }) => {
    if (!auditLogInfo) return;
    try {
      const profile = profileId ? await certificateProfileDAL.findById(profileId) : undefined;
      const resolvedProjectId = projectId ?? profile?.projectId;
      if (!resolvedProjectId) return;

      // The ids come from the caller, so never write into another org's audit log.
      const project = await projectDAL.findById(resolvedProjectId);
      if (project?.orgId !== actorOrgId) return;

      await recordCertificateIssuanceFailure(
        { auditLogService, certificateAuthorityDAL, pkiApplicationDAL },
        {
          auditLogInfo,
          projectId: resolvedProjectId,
          error,
          metadata: {
            ...metadata,
            certificateProfileId: profile?.id,
            profileName: profile?.slug,
            caId: metadata.caId ?? profile?.caId
          }
        }
      );
    } catch (lookupError) {
      logger.warn(lookupError, `Failed to record certificate issuance failure [operation=${metadata.operation}]`);
    }
  };

  const $commonNameFromCsr = (csr?: string) => {
    if (!csr) return undefined;
    try {
      return extractCertificateRequestFromCSR(csr).commonName || undefined;
    } catch {
      return undefined;
    }
  };

  const $issueCertificateFromProfile = async ({
    profileId,
    certificateRequest,
    metadata,
    actor: actorContext,
    removeRootsFromChain,
    applicationId: explicitApplicationId
  }: TIssueCertificateFromProfileDTO): Promise<TCertificateIssuanceResponse> => {
    const caller = { actor: actorContext };
    const { actor, actorId, actorOrgId } = flatActorOfCaller(caller);
    const profile = await validateProfileAndPermissions({
      profileId,
      caller,
      certificateProfileDAL,
      acmeAccountDAL,
      projectPermissionService,
      applicationPermissionService,
      requiredEnrollmentType: EnrollmentType.API,
      applicationId: explicitApplicationId
    });

    const applicationId = await $resolveApplicationIdForProfile(
      profile,
      explicitApplicationId,
      caller,
      EnrollmentType.API
    );
    const applicationName = await $resolveApplicationName(applicationId);

    const approvalPolicy = await matchCertificateRequestApprovalPolicy(
      { approvalPolicyService, approvalPolicyDAL },
      { projectId: profile.projectId, profileName: profile.slug, applicationId, actor }
    );

    const profileDefaultedRequest = applyProfileDefaults(certificateRequest, profile.defaults);
    const certificateRequestWithDefaults = toAsciiNameFields({
      ...profileDefaultedRequest,
      altNames: applyCommonNameDefaultSan({
        defaults: profile.defaults,
        enrollmentType: EnrollmentType.API,
        commonName: profileDefaultedRequest.commonName,
        subjectAlternativeNames: profileDefaultedRequest.altNames,
        requestedSubjectAlternativeNames: certificateRequest.altNames ?? []
      }).subjectAlternativeNames,
      keyAlgorithm: resolveIssuedKeyAlgorithm({
        keyAlgorithm: profileDefaultedRequest.keyAlgorithm,
        signatureAlgorithm: profileDefaultedRequest.signatureAlgorithm,
        isSelfSigned: !profile.caId
      })
    });

    const quotaUsage = await validateCertificateRequestLicense({
      request: certificateRequestWithDefaults,
      // This flow issues from altNames; the CSR flows below issue from subjectAlternativeNames.
      altNames: (certificateRequestWithDefaults.altNames ?? []).map((san) => san.value).join(","),
      projectId: profile.projectId,
      projectDAL,
      licenseService,
      quotaDeps: $quotaDeps,
      applicationId,
      profileId: profile.id,
      certificateDAL
    });

    const profileCa = profile.caId ? await certificateAuthorityDAL.findByIdWithAssociatedCa(profile.caId) : undefined;
    assertKeyIssuable({
      caName: profileCa?.name,
      caKeyAlgorithm: profileCa?.internalCa?.keyAlgorithm,
      keyAlgorithm: certificateRequestWithDefaults.keyAlgorithm,
      keyUsages: certificateRequestWithDefaults.keyUsages,
      isSelfSigned: !profile.caId
    });
    if (!profile.caId) {
      if (!certificateRequestWithDefaults.signatureAlgorithm) {
        certificateRequestWithDefaults.signatureAlgorithm = findCompositeCaSignatureAlgorithm(
          certificateRequestWithDefaults.keyAlgorithm
        );
      }
      assertSelfSignedSignatureMatchesKey(
        certificateRequestWithDefaults.signatureAlgorithm,
        certificateRequestWithDefaults.keyAlgorithm ?? CertKeyAlgorithm.RSA_2048
      );
    }

    if (approvalPolicy) {
      const profileCaKeyAlgorithm = profileCa?.internalCa?.keyAlgorithm;
      if (certificateRequestWithDefaults.signatureAlgorithm && profileCaKeyAlgorithm) {
        assertCaKeyCanSignWithAlgorithm(profileCaKeyAlgorithm, certificateRequestWithDefaults.signatureAlgorithm);
      }

      const mappedCertificateRequestForValidation = mapEnumsForValidation({
        ...certificateRequestWithDefaults,
        subjectAlternativeNames: certificateRequestWithDefaults.altNames
      });

      const policy = await certificatePolicyService.getPolicyById({
        policyId: profile.certificatePolicyId,
        internal: true
      });

      const validationResult = await certificatePolicyService.validateCertificateRequest(
        profile.certificatePolicyId,
        mappedCertificateRequestForValidation,
        { profileCustomExtensions: profile.defaults?.customExtensions }
      );

      const approvalPolicyViolations = [
        ...validationResult.errors,
        ...findMissingPolicyAlgorithmViolations(policy, {
          keyAlgorithm: certificateRequestWithDefaults.keyAlgorithm,
          signatureAlgorithm: certificateRequestWithDefaults.signatureAlgorithm
        })
      ];

      if (approvalPolicyViolations.length > 0) {
        throw new BadRequestError({
          message: describePolicyViolations(approvalPolicyViolations)
        });
      }

      const { requesterName, requesterEmail } = await resolveRequesterInfo(actor, actorId, EnrollmentType.API);
      const resourceLimits = await getResourceLimits(licenseService, actorOrgId);

      const resolvedTtl = resolveEffectiveTtl({
        requestTtl: certificateRequest.validity.ttl || undefined,
        validityDates: certificateRequestWithDefaults,
        profileDefaultTtlDays: profile.defaults?.ttlDays,
        policyMaxValidity: policy?.validity?.max,
        flowDefaultTtl: ""
      });

      const {
        certificateRequestId: certRequestId,
        approvalRequestId,
        notifyApprovers
      } = await certificateRequestDAL.transaction((tx) =>
        holdCertificateRequestForApproval(
          { certificateRequestDAL, approvalPolicyService },
          {
            approvalPolicy,
            projectId: profile.projectId,
            organizationId: actorOrgId,
            createCertificateRequest: async () => {
              // Explicitly set createdAt to ensure millisecond precision matches when used in composite FK references
              // (resource_metadata references the partitioned certificate_requests table via [id, createdAt]).
              const certRequestCreatedAt = new Date();
              const certRequest = await certificateRequestDAL.create(
                {
                  projectId: profile.projectId,
                  profileId: profile.id,
                  caId: profile.caId ?? null,
                  applicationId: applicationId ?? null,
                  commonName: certificateRequestWithDefaults.commonName || null,
                  altNames: certificateRequestWithDefaults.altNames
                    ? JSON.stringify(certificateRequestWithDefaults.altNames)
                    : null,
                  keyUsages: convertKeyUsageArrayToLegacy(certificateRequestWithDefaults.keyUsages) || [],
                  extendedKeyUsages:
                    convertExtendedKeyUsageArrayToLegacy(certificateRequestWithDefaults.extendedKeyUsages) || [],
                  notBefore: certificateRequestWithDefaults.notBefore || null,
                  notAfter: certificateRequestWithDefaults.notAfter || null,
                  keyAlgorithm: certificateRequestWithDefaults.keyAlgorithm || null,
                  signatureAlgorithm: certificateRequestWithDefaults.signatureAlgorithm || null,
                  ttl: certificateRequestWithDefaults.notAfter ? null : resolvedTtl,
                  enrollmentType: EnrollmentType.API,
                  status: CertificateRequestStatus.PENDING_APPROVAL,
                  customExtensions: validationResult.resolvedCustomExtensions
                    ? JSON.stringify(validationResult.resolvedCustomExtensions)
                    : null,
                  organization: certificateRequestWithDefaults.organization || null,
                  organizationalUnit: certificateRequestWithDefaults.organizationalUnit || null,
                  country: certificateRequestWithDefaults.country || null,
                  state: certificateRequestWithDefaults.state || null,
                  locality: certificateRequestWithDefaults.locality || null,
                  domainComponents: certificateRequestWithDefaults.domainComponents
                    ? certificateRequestWithDefaults.domainComponents.join(",")
                    : null,
                  basicConstraints: certificateRequestWithDefaults.basicConstraints
                    ? JSON.stringify(certificateRequestWithDefaults.basicConstraints)
                    : null,
                  createdAt: certRequestCreatedAt
                } as Parameters<typeof certificateRequestDAL.create>[0] & { createdAt: Date },
                tx
              );

              if (metadata && metadata.length > 0) {
                await insertMetadataForCertificateRequest(resourceMetadataDAL, {
                  metadata,
                  certificateRequestId: certRequest.id,
                  certificateRequestCreatedAt: certRequest.createdAt,
                  orgId: actorOrgId,
                  tx
                });
              }

              return certRequest;
            },
            requestData: {
              profileId,
              profileName: profile.slug,
              certificateRequest: {
                commonName: certificateRequestWithDefaults.commonName,
                organization: certificateRequestWithDefaults.organization,
                organizationalUnit: certificateRequestWithDefaults.organizationalUnit,
                country: certificateRequestWithDefaults.country,
                state: certificateRequestWithDefaults.state,
                locality: certificateRequestWithDefaults.locality,
                domainComponents: certificateRequestWithDefaults.domainComponents,
                keyUsages: certificateRequestWithDefaults.keyUsages,
                extendedKeyUsages: certificateRequestWithDefaults.extendedKeyUsages,
                altNames: certificateRequestWithDefaults.altNames,
                validity: certificateRequestWithDefaults.notAfter
                  ? certificateRequestWithDefaults.validity
                  : { ttl: resolvedTtl },
                notBefore: certificateRequestWithDefaults.notBefore?.toISOString(),
                notAfter: certificateRequestWithDefaults.notAfter?.toISOString(),
                signatureAlgorithm: certificateRequestWithDefaults.signatureAlgorithm,
                keyAlgorithm: certificateRequestWithDefaults.keyAlgorithm,
                basicConstraints: certificateRequestWithDefaults.basicConstraints,
                customExtensions: validationResult.resolvedCustomExtensions
              }
            },
            justification: `Certificate issuance request for ${certificateRequest.commonName || profile.slug}`,
            requester: { actor, actorId, name: requesterName, email: requesterEmail },
            resourceLimits,
            tx
          }
        )
      );

      await notifyApprovers();

      logger.info(
        {
          certificateRequestId: certRequestId,
          approvalRequestId,
          profileId,
          profileName: profile.slug
        },
        "Certificate request requires approval"
      );

      return {
        status: CertificateRequestStatus.PENDING_APPROVAL,
        certificateRequestId: certRequestId,
        message: "Certificate request requires approval",
        projectId: profile.projectId,
        profileName: profile.slug,
        commonName: certificateRequest.commonName,
        applicationId,
        applicationName
      };
    }

    if (certificateRequest.commonName && Array.isArray(certificateRequest.commonName)) {
      throw new BadRequestError({
        message: "commonName must be a single string, not an array"
      });
    }

    const mappedCertificateRequest = mapEnumsForValidation({
      ...certificateRequestWithDefaults,
      subjectAlternativeNames: certificateRequestWithDefaults.altNames
    });

    const policy = await certificatePolicyService.getPolicyById({
      policyId: profile.certificatePolicyId,
      internal: true
    });

    const validationResult = await certificatePolicyService.validateCertificateRequest(
      profile.certificatePolicyId,
      mappedCertificateRequest,
      { profileCustomExtensions: profile.defaults?.customExtensions }
    );

    const effectiveSignatureAlgorithm = certificateRequestWithDefaults.signatureAlgorithm as
      | CertSignatureAlgorithm
      | undefined;
    const effectiveKeyAlgorithm = certificateRequestWithDefaults.keyAlgorithm as CertKeyAlgorithm | undefined;

    const policyViolations = [
      ...validationResult.errors,
      ...findMissingPolicyAlgorithmViolations(policy, {
        keyAlgorithm: effectiveKeyAlgorithm,
        signatureAlgorithm: effectiveSignatureAlgorithm
      })
    ];

    if (policyViolations.length > 0) {
      throw new BadRequestError({
        message: describePolicyViolations(policyViolations)
      });
    }

    const { resolvedCustomExtensions } = validationResult;

    const certificateSubject = buildCertificateSubjectFromTemplate(certificateRequestWithDefaults, policy?.subject);
    const subjectAlternativeNames = buildSubjectAlternativeNamesFromTemplate(
      {
        commonName: certificateRequestWithDefaults.commonName,
        subjectAlternativeNames: certificateRequestWithDefaults.altNames
      },
      policy?.sans
    );

    const issuerType = profile?.issuerType || (profile?.caId ? IssuerType.CA : IssuerType.SELF_SIGNED);

    if (issuerType === IssuerType.SELF_SIGNED) {
      const resolvedTtl = resolveEffectiveTtl({
        requestTtl: certificateRequest.validity.ttl || undefined,
        validityDates: certificateRequestWithDefaults,
        profileDefaultTtlDays: profile.defaults?.ttlDays,
        policyMaxValidity: policy?.validity?.max,
        flowDefaultTtl: ""
      });

      const effectiveAlgorithms = getEffectiveAlgorithms(
        effectiveSignatureAlgorithm,
        effectiveKeyAlgorithm,
        undefined,
        undefined,
        { isSelfSigned: true }
      );
      const preparedSelfSigned = await prepareSelfSignedCertificate({
        certificateRequest: {
          ...certificateRequestWithDefaults,
          validity: { ttl: resolvedTtl }
        },
        policy,
        projectId: profile.projectId,
        customExtensions: resolvedCustomExtensions,
        effectiveAlgorithms,
        kmsDataKeyService,
        kmsKeyService
      });
      const effectiveApiConfig = await resolveEffectiveApiConfig({
        applicationId,
        profileId: profile.id,
        profileApiConfig: profile.apiConfig,
        pkiApplicationProfileDAL,
        apiEnrollmentConfigDAL
      });

      const result = await certificateDAL.transaction(async (tx) => {
        const processResult = await persistSelfSignedCertificate({
          prepared: preparedSelfSigned,
          certificateRequest: certificateRequestWithDefaults,
          profile,
          customExtensions: resolvedCustomExtensions,
          effectiveAlgorithms,
          certificateDAL,
          certificateBodyDAL,
          certificateSecretDAL,
          tx
        });

        const certRequestResult = await certificateRequestService.createCertificateRequest({
          internal: true,
          projectId: profile.projectId,
          tx,
          profileId: profile.id,
          applicationId,
          commonName: certificateRequestWithDefaults.commonName,
          altNames: certificateRequestWithDefaults.altNames,
          keyUsages: convertKeyUsageArrayToLegacy(certificateRequestWithDefaults.keyUsages),
          extendedKeyUsages: convertExtendedKeyUsageArrayToLegacy(certificateRequestWithDefaults.extendedKeyUsages),
          notBefore: certificateRequestWithDefaults.notBefore,
          notAfter: certificateRequestWithDefaults.notAfter,
          keyAlgorithm: effectiveKeyAlgorithm,
          signatureAlgorithm: effectiveSignatureAlgorithm,
          status: CertificateRequestStatus.ISSUED,
          certificateId: processResult.certificateData.id,
          customExtensions: resolvedCustomExtensions,
          ttl: resolvedTtl,
          enrollmentType: EnrollmentType.API,
          organization: certificateRequestWithDefaults.organization,
          organizationalUnit: certificateRequestWithDefaults.organizationalUnit,
          country: certificateRequestWithDefaults.country,
          state: certificateRequestWithDefaults.state,
          locality: certificateRequestWithDefaults.locality,
          domainComponents: certificateRequestWithDefaults.domainComponents
        });

        if (metadata && metadata.length > 0) {
          await insertMetadataForCertificate(resourceMetadataDAL, {
            metadata,
            certificateId: processResult.certificateData.id,
            orgId: actorOrgId,
            tx
          });
          await insertMetadataForCertificateRequest(resourceMetadataDAL, {
            metadata,
            certificateRequestId: certRequestResult.id,
            certificateRequestCreatedAt: certRequestResult.createdAt,
            orgId: actorOrgId,
            tx
          });
        }

        const finalRenewBeforeDays = calculateFinalRenewBeforeDays(
          { apiConfig: effectiveApiConfig },
          resolvedTtl,
          processResult.selfSignedResult.notAfter
        );

        if (finalRenewBeforeDays !== undefined) {
          await certificateDAL.updateById(
            processResult.certificateData.id,
            {
              renewBeforeDays: finalRenewBeforeDays
            },
            tx
          );
        }

        if (applicationId) {
          await certificateDAL.updateById(processResult.certificateData.id, { applicationId }, tx);
        }

        await $emitIssuanceAlert(
          {
            certificateId: processResult.certificateData.id,
            projectId: profile.projectId,
            orgId: profile.project?.orgId,
            applicationId
          },
          tx
        );

        return { ...processResult, certificateRequestId: certRequestResult.id };
      });

      const { selfSignedResult, certificateData, certificateRequestId } = result;

      const subjectCommonName =
        (selfSignedResult.certificateSubject.common_name as string) ||
        certificateRequest.commonName ||
        "Self-signed Certificate";

      const permission = await projectPermissionService.getProjectPermission({
        actor: actorContext,
        projectId: profile.projectId,
        type: ProjectType.CertificateManager
      });

      let canReadPrivateKey: boolean;
      if (applicationId) {
        const resourcePermission = await applicationPermissionService.getApplicationPermission({
          actor: actorContext,
          projectId: profile.projectId,
          applicationId
        });
        canReadPrivateKey = resourcePermission.can({
          action: ApplicationCertificatePermissionActions.ReadPrivateKey,
          subject: ApplicationPermissionSub.Certificates
        });
      } else {
        canReadPrivateKey = permission.can({
          action: ProjectPermissionCertificateActions.ReadPrivateKey,
          subject: ProjectPermissionSub.Certificates,
          fields: buildCertificateReadPrivateKeyFields(certificateData, metadata)
        });
      }

      const privateKeyForResponse = canReadPrivateKey ? selfSignedResult.privateKey.toString("utf8") : undefined;

      try {
        await pkiAlertV2Queue?.queueCertificateEvent({
          certificateId: certificateData.id,
          projectId: profile.projectId,
          eventType: PkiAlertEventType.ISSUANCE,
          applicationId: applicationId ?? null
        });
      } catch {
        logger.debug("Failed to queue PKI issuance alert event");
      }

      if (certificateData.id && applicationId) {
        await queueCertificateFilterReconcile(certificateData.id, applicationId, pkiSyncQueue);
      }

      await $reportCertificateIssued({
        orgId: profile.project?.orgId ?? actorOrgId,
        projectId: profile.projectId,
        profileId,
        applicationId,
        enrollmentType: EnrollmentType.API,
        operation: CertificateIssuanceOperation.ISSUE,
        actor,
        actorId
      });

      return {
        status: CertificateRequestStatus.ISSUED,
        certificate: selfSignedResult.certificate.toString("utf8"),
        issuingCaCertificate: "",
        certificateChain: selfSignedResult.certificate.toString("utf8"),
        privateKey: privateKeyForResponse,
        serialNumber: selfSignedResult.serialNumber,
        certificateId: certificateData.id,
        certificateRequestId,
        projectId: profile.projectId,
        profileName: profile.slug,
        commonName: subjectCommonName,
        applicationId,
        applicationName
      };
    }

    if (!profileCa) {
      throw profileHasNoCaError(profile.slug);
    }

    const ca = profileCa;

    assertCaInProfileProject(ca, profile);

    validateCaSupport(ca, "direct certificate issuance");
    validateAlgorithmCompatibility(ca, policy);

    const shouldIssueAsCA = certificateRequest.basicConstraints?.isCA === true;
    const policyIsCAState: CertPolicyState =
      (policy.basicConstraints?.isCA as CertPolicyState) || CertPolicyState.DENIED;

    if (shouldIssueAsCA && policyIsCAState === CertPolicyState.DENIED) {
      throw new BadRequestError({
        message:
          "CA certificate issuance is not allowed by this policy. The policy's CA:true basicConstraints must be set to 'allowed' or 'required'."
      });
    }

    const caBasicConstraints = shouldIssueAsCA
      ? { isCA: true, pathLength: policy.basicConstraints?.maxPathLength }
      : undefined;

    const effectiveTtl = resolveEffectiveTtl({
      requestTtl: certificateRequest.validity.ttl,
      validityDates: certificateRequestWithDefaults,
      profileDefaultTtlDays: profile.defaults?.ttlDays,
      policyMaxValidity: policy?.validity?.max,
      flowDefaultTtl: ""
    });
    const effectiveApiConfig = await resolveEffectiveApiConfig({
      applicationId,
      profileId: profile.id,
      profileApiConfig: profile.apiConfig,
      pkiApplicationProfileDAL,
      apiEnrollmentConfigDAL
    });

    const $recordInternalCaIssuance = async (certificateRecord: TCertificates, tx: Knex): Promise<string> => {
      const finalRenewBeforeDays = calculateFinalRenewBeforeDays(
        { apiConfig: effectiveApiConfig },
        effectiveTtl,
        new Date(certificateRecord.notAfter)
      );

      const updateData: { profileId: string; renewBeforeDays?: number; applicationId?: string } = {
        profileId
      };
      if (finalRenewBeforeDays !== undefined) {
        updateData.renewBeforeDays = finalRenewBeforeDays;
      }
      if (applicationId) {
        updateData.applicationId = applicationId;
      }
      await certificateDAL.updateById(certificateRecord.id, updateData, tx);

      const certRequestResult = await certificateRequestService.createCertificateRequest({
        internal: true,
        projectId: profile.projectId,
        tx,
        caId: ca.id,
        profileId: profile.id,
        applicationId,
        commonName: certificateRequestWithDefaults.commonName,
        altNames: certificateRequestWithDefaults.altNames,
        keyUsages: convertKeyUsageArrayToLegacy(certificateRequestWithDefaults.keyUsages),
        extendedKeyUsages: convertExtendedKeyUsageArrayToLegacy(certificateRequestWithDefaults.extendedKeyUsages),
        notBefore: certificateRequestWithDefaults.notBefore,
        notAfter: certificateRequestWithDefaults.notAfter,
        keyAlgorithm: effectiveKeyAlgorithm,
        signatureAlgorithm: effectiveSignatureAlgorithm,
        status: CertificateRequestStatus.ISSUED,
        certificateId: certificateRecord.id,
        customExtensions: resolvedCustomExtensions,
        basicConstraints: certificateRequestWithDefaults.basicConstraints,
        ttl: effectiveTtl,
        enrollmentType: EnrollmentType.API,
        organization: certificateRequestWithDefaults.organization,
        organizationalUnit: certificateRequestWithDefaults.organizationalUnit,
        country: certificateRequestWithDefaults.country,
        state: certificateRequestWithDefaults.state,
        locality: certificateRequestWithDefaults.locality,
        domainComponents: certificateRequestWithDefaults.domainComponents
      });

      if (metadata && metadata.length > 0) {
        await insertMetadataForCertificate(resourceMetadataDAL, {
          metadata,
          certificateId: certificateRecord.id,
          orgId: actorOrgId,
          tx
        });
        await insertMetadataForCertificateRequest(resourceMetadataDAL, {
          metadata,
          certificateRequestId: certRequestResult.id,
          certificateRequestCreatedAt: certRequestResult.createdAt,
          orgId: actorOrgId,
          tx
        });
      }

      await $emitIssuanceAlert(
        {
          certificateId: certificateRecord.id,
          projectId: profile.projectId,
          orgId: profile.project?.orgId,
          applicationId
        },
        tx
      );

      return certRequestResult.id;
    };

    const persisted: { cert?: TCertificates; certificateRequestId?: string } = {};
    const { certificate, certificateChain, issuingCaCertificate, privateKey, serialNumber } =
      await internalCaService.issueCertFromCa({
        caId: ca.id,
        friendlyName: certificateSubject.common_name || "Certificate",
        commonName: certificateSubject.common_name || "",
        altNames: subjectAlternativeNames,
        altNameEntries: certificateRequestWithDefaults.altNames,
        basicConstraints: caBasicConstraints,
        pathLength: certificateRequestWithDefaults.basicConstraints?.pathLength,
        ttl: effectiveTtl,
        keyUsages: convertKeyUsageArrayToLegacy(certificateRequestWithDefaults.keyUsages) || [],
        extendedKeyUsages: convertExtendedKeyUsageArrayToLegacy(certificateRequestWithDefaults.extendedKeyUsages) || [],
        notBefore: normalizeDateForApi(certificateRequest.notBefore),
        notAfter: normalizeDateForApi(certificateRequest.notAfter),
        signatureAlgorithm: effectiveSignatureAlgorithm,
        keyAlgorithm: effectiveKeyAlgorithm,
        isFromProfile: true,
        organization: certificateRequestWithDefaults.organization,
        ou: certificateRequestWithDefaults.organizationalUnit,
        country: certificateRequestWithDefaults.country,
        state: certificateRequestWithDefaults.state,
        locality: certificateRequestWithDefaults.locality,
        domainComponents: certificateRequestWithDefaults.domainComponents,
        customExtensions: resolvedCustomExtensions,
        internal: true as const,
        onPersisted: async (certificateRecord, tx) => {
          persisted.cert = certificateRecord;
          persisted.certificateRequestId = await $recordInternalCaIssuance(certificateRecord, tx);
        }
      });
    const { cert, certificateRequestId } = persisted;
    if (!cert || !certificateRequestId) {
      throw new NotFoundError({ message: "Certificate was issued but could not be found in database" });
    }

    let finalCertificateChain = bufferToString(certificateChain);
    if (removeRootsFromChain) {
      finalCertificateChain = removeRootCaFromChain(finalCertificateChain);
    }

    // Check if user has permission to read private key
    const permission = await projectPermissionService.getProjectPermission({
      actor: actorContext,
      projectId: profile.projectId,
      type: ProjectType.CertificateManager
    });

    let canReadPrivateKey: boolean;
    if (applicationId) {
      const resourcePermission = await applicationPermissionService.getApplicationPermission({
        actor: actorContext,
        projectId: profile.projectId,
        applicationId
      });
      canReadPrivateKey = resourcePermission.can({
        action: ApplicationCertificatePermissionActions.ReadPrivateKey,
        subject: ApplicationPermissionSub.Certificates
      });
    } else {
      canReadPrivateKey = permission.can({
        action: ProjectPermissionCertificateActions.ReadPrivateKey,
        subject: ProjectPermissionSub.Certificates,
        fields: buildCertificateReadPrivateKeyFields(cert, metadata)
      });
    }

    const privateKeyForResponse = canReadPrivateKey ? bufferToString(privateKey) : undefined;

    try {
      await pkiAlertV2Queue?.queueCertificateEvent({
        certificateId: cert.id,
        projectId: profile.projectId,
        eventType: PkiAlertEventType.ISSUANCE,
        applicationId: applicationId ?? null
      });
    } catch {
      logger.debug("Failed to queue PKI issuance alert event");
    }

    if (cert.id && applicationId) {
      await queueCertificateFilterReconcile(cert.id, applicationId, pkiSyncQueue);
    }

    await $reportCertificateIssued({
      orgId: profile.project?.orgId ?? actorOrgId,
      projectId: profile.projectId,
      profileId,
      applicationId,
      enrollmentType: EnrollmentType.API,
      operation: CertificateIssuanceOperation.ISSUE,
      actor,
      actorId
    });

    await $recordQuotaUsage(quotaUsage);

    return {
      status: CertificateRequestStatus.ISSUED,
      certificate: bufferToString(certificate),
      issuingCaCertificate: bufferToString(issuingCaCertificate),
      certificateChain: finalCertificateChain,
      privateKey: privateKeyForResponse,
      serialNumber,
      certificateId: cert.id,
      certificateRequestId,
      projectId: profile.projectId,
      profileName: profile.slug,
      commonName: cert.commonName || "",
      applicationId,
      applicationName
    };
  };

  const $signCertificateFromProfile = async (
    dto: TSignCertificateFromProfileDTO
  ): Promise<TCertificateIssuanceResponse> => {
    const {
      profileId,
      csr,
      validity,
      notBefore,
      notAfter,
      enrollmentType,
      metadata,
      removeRootsFromChain,
      basicConstraints,
      applicationId: explicitApplicationId,
      acmeOrderId,
      issuanceOperation,
      issuerNameOverride,
      additionalExtensions,
      originalCertificateId,
      onCertificateRequestPersisted,
      renewalCommonNameSanTypes
    } = dto;
    const { actor, actorId, actorOrgId } = flatActorOfCaller(dto);
    if (issuerNameOverride && !ISSUER_NAMED_ENROLLMENT_TYPES.has(enrollmentType)) {
      throw new BadRequestError({
        message: `${ENROLLMENT_TYPE_NAME_MAP[enrollmentType]} enrollment cannot replace the names in the certificate request.`
      });
    }

    const isRenewal = issuanceOperation === CertificateIssuanceOperation.RENEW;
    const profile = await validateProfileAndPermissions({
      profileId,
      caller: dto,
      certificateProfileDAL,
      acmeAccountDAL,
      projectPermissionService,
      applicationPermissionService,
      requiredEnrollmentType: enrollmentType,
      applicationId: explicitApplicationId
    });
    const applicationId = await $resolveApplicationIdForProfile(profile, explicitApplicationId, dto, enrollmentType);
    const applicationName = await $resolveApplicationName(applicationId);

    if (!profile.caId) {
      throw selfSignedProfileCannotSignCsrError(profile.slug);
    }

    const ca = await certificateAuthorityDAL.findByIdWithAssociatedCa(profile.caId);

    assertCaInProfileProject(ca, profile);

    validateCaSupport(ca, "CSR signing");

    const policy = await certificatePolicyService.getPolicyById({
      policyId: profile.certificatePolicyId,
      internal: true
    });

    const csrCertificateRequest = extractCertificateRequestFromCSR(csr);
    const additionalExtensionOids = (additionalExtensions ?? []).map((extension) => extension.oid);
    const requestedCertificate: TCertificateRequest = {
      ...applyIssuerNameOverride(csrCertificateRequest, issuerNameOverride, profile.defaults),
      ...(csrCertificateRequest.customExtensions && {
        customExtensions: csrCertificateRequest.customExtensions.filter(
          (extension) => !additionalExtensionOids.includes(extension.oid)
        )
      })
    };
    const certificateRequest = applyProfileDefaults(requestedCertificate, profile.defaults);
    // Read before converting domain components, as the order path does. An issuer name override
    // replaces the CSR's names, so they are never signed.
    const csrEncodedNames = issuerNameOverride ? undefined : extractCsrEncodedNames(csr);
    // Domain components a profile supplies are written by Infisical, so they are converted like a request body's.
    if (certificateRequest.domainComponents) {
      certificateRequest.domainComponents = toAsciiDomainComponents(certificateRequest.domainComponents);
    }
    const mappedCertificateRequest = mapEnumsForValidation(certificateRequest);
    const {
      subjectAlternativeNames: subjectAlternativeNamesWithCommonName,
      altNameEntries: altNameEntriesWithCommonName
    } = applyCommonNameDefaultSan({
      defaults: renewalCommonNameSanTypes ? toCommonNameDefaults(renewalCommonNameSanTypes) : profile.defaults,
      enrollmentType,
      commonName: certificateRequest.commonName,
      csrCommonName: csrCertificateRequest.commonName,
      subjectAlternativeNames: certificateRequest.subjectAlternativeNames
    });
    mappedCertificateRequest.subjectAlternativeNames = subjectAlternativeNamesWithCommonName;

    const { keyAlgorithm: extractedKeyAlgorithm, signatureAlgorithm: csrSignatureAlgorithm } =
      extractAlgorithmsFromCSR(csr);
    const effectiveSignatureAlgorithm = ca.internalCa
      ? resolveCsrSigningAlgorithm({
          caKeyAlgorithm: ca.internalCa.keyAlgorithm as CertKeyAlgorithm,
          requiredSignatureAlgorithm: await caKeySourceService.getRequiredSignatureAlgorithm({
            caId: ca.id,
            keyAlgorithm: ca.internalCa.keyAlgorithm as CertKeyAlgorithm
          }),
          profileDefaultSignatureAlgorithm: profile.defaults?.signatureAlgorithm,
          csrSignatureAlgorithm
        })
      : csrSignatureAlgorithm;

    mappedCertificateRequest.keyAlgorithm = extractedKeyAlgorithm;
    mappedCertificateRequest.signatureAlgorithm = effectiveSignatureAlgorithm;

    await assertCsrKeyIssuable({
      caName: ca.name,
      caKeyAlgorithm: ca.internalCa?.keyAlgorithm,
      csr: parseCsr(csr),
      keyUsages: mappedCertificateRequest.keyUsages,
      hideCaName: enrollmentType !== EnrollmentType.API
    });

    // Also the gate for the ACME and SCEP internal-CA branches, which sign through here. Their
    // external-CA branches queue issuance instead and are gated in their own services.
    const quotaUsage = await validateCertificateRequestLicense({
      request: mappedCertificateRequest,
      altNames: (mappedCertificateRequest.subjectAlternativeNames ?? []).map((san) => san.value).join(","),
      projectId: profile.projectId,
      projectDAL,
      licenseService,
      quotaDeps: $quotaDeps,
      applicationId,
      profileId: profile.id,
      certificateDAL:
        isRenewal && (await replacesLiveCertificate(certificateDAL, originalCertificateId)) ? undefined : certificateDAL
    });

    // When notAfter is explicitly provided, validate using date range (notAfter overrides TTL in cert generation).
    // Otherwise, validate using TTL. These are mutually exclusive to avoid "Cannot specify both" validation error.
    if (notAfter) {
      mappedCertificateRequest.notBefore = notBefore;
      mappedCertificateRequest.notAfter = notAfter;
    } else {
      mappedCertificateRequest.validity = validity;
    }

    // Determine effective basicConstraints early (before approval flow)
    // so it's available for both the approval path and direct signing path.
    // Per RFC 5280, keyCertSign in key usage implies CA certificate. We add this because some clients will not send basicConstraints in the CSR.
    const csrHasKeyCertSign = certificateRequest.keyUsages?.includes(CertKeyUsageType.KEY_CERT_SIGN) ?? false;
    const effectiveBasicConstraints = basicConstraints ?? certificateRequest.basicConstraints;
    const shouldIssueAsCA = effectiveBasicConstraints?.isCA === true || csrHasKeyCertSign;

    // Compute the final basicConstraints to store/use
    const resolvedBasicConstraints = shouldIssueAsCA
      ? { isCA: true, pathLength: effectiveBasicConstraints?.pathLength }
      : effectiveBasicConstraints;

    if (resolvedBasicConstraints) {
      mappedCertificateRequest.basicConstraints = resolvedBasicConstraints;
    }

    const validationResult = await certificatePolicyService.validateCertificateRequest(
      profile.certificatePolicyId,
      mappedCertificateRequest,
      {
        encodedNames: csrEncodedNames,
        profileCustomExtensions: profile.defaults?.customExtensions,
        issuerAddedExtensions: additionalExtensions?.map((extension) => ({
          oid: extension.oid,
          critical: extension.critical,
          value: extension.value.toString("base64"),
          issuerAdded: true
        }))
      }
    );

    if (!validationResult.isValid) {
      throw new BadRequestError({
        message: describePolicyViolations(validationResult.errors)
      });
    }

    const { resolvedCustomExtensions } = validationResult;

    validateAlgorithmCompatibility(ca, policy);

    const policyIsCAState: CertPolicyState =
      (policy.basicConstraints?.isCA as CertPolicyState) || CertPolicyState.DENIED;

    if (shouldIssueAsCA && policyIsCAState === CertPolicyState.DENIED) {
      throw new BadRequestError({
        message:
          "CA certificate issuance is not allowed by this policy. The policy's CA:true basicConstraints must be set to 'allowed' or 'required'."
      });
    }

    const renewedFromCertificateId = RENEWAL_LINKED_ENROLLMENT_TYPES.has(enrollmentType)
      ? originalCertificateId
      : undefined;

    const approvalPolicy = await matchCertificateRequestApprovalPolicy(
      { approvalPolicyService, approvalPolicyDAL },
      {
        projectId: profile.projectId,
        profileName: profile.slug,
        applicationId,
        actor,
        operation: isRenewal ? CertRequestPolicyOperation.Renewal : CertRequestPolicyOperation.Issuance
      }
    );

    const effectiveTtl = resolveEffectiveTtl({
      requestTtl: validity.ttl,
      validityDates: { notBefore, notAfter },
      profileDefaultTtlDays: profile.defaults?.ttlDays,
      policyMaxValidity: policy?.validity?.max,
      flowDefaultTtl: ""
    });

    if (approvalPolicy) {
      const { requesterName, requesterEmail } = await resolveRequesterInfo(actor, actorId, enrollmentType);
      const resourceLimits = await getResourceLimits(licenseService, actorOrgId);

      const {
        certificateRequestId: certRequestId,
        approvalRequestId,
        notifyApprovers
      } = await certificateRequestDAL.transaction(async (tx) => {
        let renewedCertificateName: string | undefined;
        if (isRenewal && originalCertificateId) {
          const original = await assertNoRenewalAwaitingApproval(
            certificateDAL,
            { certificateId: originalCertificateId, projectId: profile.projectId },
            tx
          );
          renewedCertificateName = original ? getRenewedCertificateName(original) : undefined;
        }
        return holdCertificateRequestForApproval(
          { certificateRequestDAL, approvalPolicyService },
          {
            approvalPolicy,
            projectId: profile.projectId,
            organizationId: actorOrgId,
            createCertificateRequest: async () => {
              // Explicitly set createdAt to ensure millisecond precision matches when used in composite FK references
              const certRequestCreatedAt = new Date();
              const certRequest = await certificateRequestDAL.create(
                {
                  projectId: profile.projectId,
                  profileId: profile.id,
                  caId: profile.caId ?? null,
                  applicationId: applicationId ?? null,
                  csr,
                  commonName: mappedCertificateRequest.commonName || null,
                  altNames: mappedCertificateRequest.subjectAlternativeNames
                    ? JSON.stringify(mappedCertificateRequest.subjectAlternativeNames)
                    : null,
                  domainComponents: mappedCertificateRequest.domainComponents
                    ? mappedCertificateRequest.domainComponents.join(",")
                    : null,
                  keyUsages: convertKeyUsageArrayToLegacy(mappedCertificateRequest.keyUsages) || [],
                  extendedKeyUsages:
                    convertExtendedKeyUsageArrayToLegacy(mappedCertificateRequest.extendedKeyUsages) || [],
                  organization: mappedCertificateRequest.organization || null,
                  organizationalUnit: mappedCertificateRequest.organizationalUnit || null,
                  country: mappedCertificateRequest.country || null,
                  state: mappedCertificateRequest.state || null,
                  locality: mappedCertificateRequest.locality || null,
                  notBefore: notBefore || null,
                  notAfter: notAfter || null,
                  keyAlgorithm: extractedKeyAlgorithm || null,
                  signatureAlgorithm: effectiveSignatureAlgorithm || null,
                  ttl: notAfter ? null : effectiveTtl,
                  enrollmentType,
                  status: CertificateRequestStatus.PENDING_APPROVAL,
                  basicConstraints: resolvedBasicConstraints ? JSON.stringify(resolvedBasicConstraints) : null,
                  customExtensions: resolvedCustomExtensions ? JSON.stringify(resolvedCustomExtensions) : null,
                  renewedFromCertificateId: renewedFromCertificateId ?? null,
                  createdAt: certRequestCreatedAt
                } as Parameters<typeof certificateRequestDAL.create>[0] & { createdAt: Date },
                tx
              );

              if (metadata && metadata.length > 0) {
                await insertMetadataForCertificateRequest(resourceMetadataDAL, {
                  metadata,
                  certificateRequestId: certRequest.id,
                  certificateRequestCreatedAt: certRequest.createdAt,
                  orgId: actorOrgId,
                  tx
                });
              }

              await onCertificateRequestPersisted?.(certRequest, tx);

              return certRequest;
            },
            requestData: {
              profileId,
              profileName: profile.slug,
              certificateRequest: {
                commonName: mappedCertificateRequest.commonName,
                organization: mappedCertificateRequest.organization,
                organizationalUnit: mappedCertificateRequest.organizationalUnit,
                country: mappedCertificateRequest.country,
                state: mappedCertificateRequest.state,
                locality: mappedCertificateRequest.locality,
                domainComponents: mappedCertificateRequest.domainComponents,
                keyUsages: mappedCertificateRequest.keyUsages,
                extendedKeyUsages: mappedCertificateRequest.extendedKeyUsages,
                altNames: mappedCertificateRequest.subjectAlternativeNames,
                validity: notAfter ? validity : { ttl: effectiveTtl },
                notBefore: notBefore?.toISOString(),
                notAfter: notAfter?.toISOString(),
                signatureAlgorithm: effectiveSignatureAlgorithm,
                keyAlgorithm: extractedKeyAlgorithm,
                basicConstraints: resolvedBasicConstraints,
                customExtensions: resolvedCustomExtensions
              },
              ...(isRenewal &&
                originalCertificateId && {
                  renewalOfCertificateId: originalCertificateId,
                  ...(renewedCertificateName && { renewalOfCertificateName: renewedCertificateName })
                })
            },
            justification: `Certificate signing request for ${mappedCertificateRequest.commonName || profile.slug}`,
            requester: { actor, actorId, name: requesterName, email: requesterEmail },
            resourceLimits,
            tx
          }
        );
      });

      await notifyApprovers();

      logger.info(
        {
          certificateRequestId: certRequestId,
          approvalRequestId,
          profileId,
          profileName: profile.slug
        },
        "CSR signing request requires approval"
      );

      return {
        status: CertificateRequestStatus.PENDING_APPROVAL,
        certificateRequestId: certRequestId,
        message: "Certificate signing request requires approval",
        projectId: profile.projectId,
        profileName: profile.slug,
        commonName: mappedCertificateRequest.commonName,
        applicationId,
        applicationName
      };
    }

    const effectiveKeyAlgorithm = extractedKeyAlgorithm;

    // Transform policy basicConstraints to the format expected by the CA service
    const caBasicConstraints = shouldIssueAsCA
      ? { isCA: true, pathLength: policy.basicConstraints?.maxPathLength }
      : undefined;

    const subjectOverride = buildIssuanceSubject(csr, certificateRequest, issuerNameOverride);

    // Record intent before the irreversible act. Signing is an external side effect that no database
    // rollback can undo, so the only way to stay accountable for it is to have a row on disk that
    // says what we were about to do. If signing or persistence fails, this request is what makes the
    // failure reportable and reconcilable, instead of leaving behind a stored certificate that
    // nothing references.
    const pendingRequest = await certificateRequestService.createCertificateRequest({
      internal: true,
      projectId: profile.projectId,
      caId: ca.id,
      profileId: profile.id,
      applicationId,
      acmeOrderId,
      csr,
      commonName: mappedCertificateRequest.commonName,
      altNames: mappedCertificateRequest.subjectAlternativeNames,
      domainComponents: mappedCertificateRequest.domainComponents,
      keyUsages: convertKeyUsageArrayToLegacy(mappedCertificateRequest.keyUsages),
      extendedKeyUsages: convertExtendedKeyUsageArrayToLegacy(mappedCertificateRequest.extendedKeyUsages),
      notBefore,
      notAfter,
      keyAlgorithm: effectiveKeyAlgorithm,
      signatureAlgorithm: effectiveSignatureAlgorithm,
      status: CertificateRequestStatus.PENDING,
      basicConstraints,
      customExtensions: resolvedCustomExtensions,
      ttl: effectiveTtl,
      enrollmentType,
      organization: mappedCertificateRequest.organization,
      organizationalUnit: mappedCertificateRequest.organizationalUnit,
      country: mappedCertificateRequest.country,
      state: mappedCertificateRequest.state,
      locality: mappedCertificateRequest.locality
    });

    const effectiveApiConfig = await resolveEffectiveApiConfig({
      applicationId,
      profileId: profile.id,
      profileApiConfig: profile.apiConfig,
      pkiApplicationProfileDAL,
      apiEnrollmentConfigDAL
    });

    let certResult: Awaited<ReturnType<typeof internalCaService.signCertFromCa>>;
    let replacedCertificateId: string | null = null;
    try {
      // No transaction is open across this call. signCertFromCa does its reads, CA key access and
      // signing unwrapped, then opens one short transaction for the writes and invokes onPersisted
      // inside it, so the certificate rows and the bookkeeping below commit together.
      certResult = await internalCaService.signCertFromCa({
        isInternal: true,
        caId: ca.id,
        csr,
        subjectOverride,
        basicConstraints: caBasicConstraints,
        pathLength: effectiveBasicConstraints?.pathLength,
        ttl: effectiveTtl,
        altNameEntries: resolveSignedAltNameEntries(altNameEntriesWithCommonName, issuerNameOverride),
        notBefore: normalizeDateForApi(notBefore),
        notAfter: normalizeDateForApi(notAfter),
        keyUsages: certificateRequest.keyUsages
          ? convertKeyUsageArrayToLegacy(certificateRequest.keyUsages)
          : undefined,
        extendedKeyUsages: certificateRequest.extendedKeyUsages
          ? convertExtendedKeyUsageArrayToLegacy(certificateRequest.extendedKeyUsages)
          : undefined,
        signatureAlgorithm: effectiveSignatureAlgorithm,
        keyAlgorithm: effectiveKeyAlgorithm,
        customExtensions: resolvedCustomExtensions,
        isFromProfile: true,
        hideCaName: enrollmentType !== EnrollmentType.API,
        onPersisted: async (newCert, tx) => {
          const finalRenewBeforeDays = calculateFinalRenewBeforeDays(
            { apiConfig: effectiveApiConfig },
            effectiveTtl,
            new Date(newCert.notAfter)
          );

          const updateData: { profileId: string; renewBeforeDays?: number; applicationId?: string } = {
            profileId
          };
          if (finalRenewBeforeDays !== undefined) {
            updateData.renewBeforeDays = finalRenewBeforeDays;
          }
          if (applicationId) {
            updateData.applicationId = applicationId;
          }
          await certificateDAL.updateById(newCert.id, updateData, tx);

          // Records the outcome: flips the request to ISSUED and links the certificate in one update.
          // Returns null when the request is no longer attachable, meaning it left a pending status
          // while the signing above was in flight — cancelled by a user, or failed by ACME order
          // reconciliation. Throwing here rolls this transaction back, certificate rows included, so a
          // cancelled request can never silently yield an issued certificate. The signature itself is
          // wasted, which is the right trade: an unstored signature costs an HSM operation and a
          // serial, whereas committing would hand back a certificate nothing accounts for.
          await attachCertificateToPendingRequest(
            certificateRequestDAL,
            {
              certificateRequestId: pendingRequest.id,
              certificateId: newCert.id,
              projectId: profile.projectId,
              operation: CertificateIssuanceOperation.SIGN
            },
            tx
          );
          await onCertificateRequestPersisted?.(pendingRequest, tx);

          await $emitIssuanceAlert(
            {
              certificateId: newCert.id,
              projectId: profile.projectId,
              orgId: profile.project?.orgId,
              applicationId
            },
            tx
          );

          if (metadata && metadata.length > 0) {
            await insertMetadataForCertificate(resourceMetadataDAL, {
              metadata,
              certificateId: newCert.id,
              orgId: actorOrgId,
              tx
            });
            await insertMetadataForCertificateRequest(resourceMetadataDAL, {
              metadata,
              certificateRequestId: pendingRequest.id,
              certificateRequestCreatedAt: pendingRequest.createdAt,
              orgId: actorOrgId,
              tx
            });
          }

          if (isRenewal && originalCertificateId) {
            // Locks the certificate the client renewed from, so a second re-enrollment with it waits and links to the new end.
            const original = await certificateDAL.findByIdForUpdate(originalCertificateId, tx);
            if (original) {
              assertCertificateNotDeleted(original);
              assertCertificateNotRevoked(original);
            }
            replacedCertificateId = await linkRenewedCertificateWithSyncsAndMetadata(
              { certificateDAL, certificateSyncDAL, resourceMetadataDAL },
              originalCertificateId,
              newCert.id,
              tx
            );
          }
        }
      });
    } catch (err) {
      await markPendingRequestFailed(certificateRequestDAL, {
        certificateRequestId: pendingRequest.id,
        error: err,
        fallbackMessage: "Certificate issuance failed"
      });
      tagErrorWithCertificateRequest(err, pendingRequest.id);
      throw err;
    }

    const { certificate, certificateChain, issuingCaCertificate, serialNumber } = certResult;

    const certificateString = extractCertificateFromBuffer(certificate as unknown as Buffer);
    let certificateChainString = extractCertificateFromBuffer(certificateChain as unknown as Buffer);
    if (removeRootsFromChain) {
      certificateChainString = removeRootCaFromChain(certificateChainString);
    }

    try {
      await pkiAlertV2Queue?.queueCertificateEvent({
        certificateId: certResult.certificateId,
        projectId: profile.projectId,
        eventType: PkiAlertEventType.ISSUANCE,
        applicationId: applicationId ?? null
      });
    } catch {
      logger.debug("Failed to queue PKI issuance alert event");
    }

    if (certResult.certificateId && applicationId) {
      await queueCertificateFilterReconcile(certResult.certificateId, applicationId, pkiSyncQueue);
    }

    if (replacedCertificateId) {
      await syncRenewedCertificate(
        { renewedCertificateId: certResult.certificateId, replacedCertificateId, applicationId },
        { certificateSyncDAL, pkiSyncDAL, pkiSyncQueue }
      );
    }

    await $reportCertificateIssued({
      orgId: profile.project?.orgId ?? actorOrgId,
      projectId: profile.projectId,
      profileId,
      applicationId,
      enrollmentType,
      operation: CertificateIssuanceOperation.SIGN,
      actor,
      actorId
    });

    await $recordQuotaUsage(quotaUsage);

    return {
      status: CertificateRequestStatus.ISSUED,
      certificate: certificateString,
      issuingCaCertificate: extractCertificateFromBuffer(issuingCaCertificate as unknown as Buffer),
      certificateChain: certificateChainString,
      serialNumber,
      certificateId: certResult.certificateId,
      certificateRequestId: pendingRequest.id,
      projectId: profile.projectId,
      profileName: profile.slug,
      commonName: certResult.commonName || "",
      applicationId,
      applicationName
    };
  };

  const $orderCertificate = async ({
    profileId,
    certificateOrder,
    metadata,
    actor: actorContext,
    applicationId: explicitApplicationId
  }: TOrderCertificateFromProfileDTO): Promise<TCertificateIssuanceResponse> => {
    const caller = { actor: actorContext };
    const { actor, actorId, actorOrgId } = flatActorOfCaller(caller);
    const profile = await validateProfileAndPermissions({
      profileId,
      caller,
      certificateProfileDAL,
      acmeAccountDAL,
      projectPermissionService,
      applicationPermissionService,
      requiredEnrollmentType: EnrollmentType.API,
      applicationId: explicitApplicationId
    });
    const applicationId = await $resolveApplicationIdForProfile(
      profile,
      explicitApplicationId,
      caller,
      EnrollmentType.API
    );
    const applicationName = await $resolveApplicationName(applicationId);

    let certificateRequest: TCertificateRequest;
    let extractedKeyAlgorithm: string | undefined;
    let extractedSignatureAlgorithm: string | undefined;

    if (certificateOrder.csr) {
      if (certificateOrder.customExtensions?.length) {
        throw new BadRequestError({ message: CUSTOM_EXTENSIONS_WITH_CSR_ERROR_MESSAGE });
      }

      const csrRequest = extractCertificateRequestFromCSR(certificateOrder.csr);
      certificateRequest = applyProfileDefaults(csrRequest, profile.defaults);
      const algorithms = extractAlgorithmsFromCSR(certificateOrder.csr);
      extractedKeyAlgorithm = algorithms.keyAlgorithm;
      extractedSignatureAlgorithm = algorithms.signatureAlgorithm;
      certificateRequest.validity = certificateOrder.validity;
      if (certificateOrder.notBefore && certificateOrder.notAfter) {
        certificateRequest.notBefore = certificateOrder.notBefore;
        certificateRequest.notAfter = certificateOrder.notAfter;
      }
    } else {
      const orderedFields = {
        commonName: certificateOrder.commonName,
        keyUsages: certificateOrder.keyUsages,
        extendedKeyUsages: certificateOrder.extendedKeyUsages,
        subjectAlternativeNames: certificateOrder.altNames?.length
          ? certificateOrder.altNames
          : getFixedDefaultSubjectAltNames(profile.defaults),
        notBefore: certificateOrder.notBefore,
        notAfter: certificateOrder.notAfter,
        signatureAlgorithm: certificateOrder.signatureAlgorithm,
        keyAlgorithm: certificateOrder.keyAlgorithm,
        basicConstraints: certificateOrder.basicConstraints,
        organization: certificateOrder.organization,
        organizationalUnit: certificateOrder.organizationalUnit,
        country: certificateOrder.country,
        state: certificateOrder.state,
        locality: certificateOrder.locality,
        customExtensions: certificateOrder.customExtensions
      };
      const rawRequest = {
        validity: certificateOrder.validity,
        ...Object.fromEntries(Object.entries(orderedFields).filter(([, value]) => value !== undefined))
      } as TCertificateRequest;
      certificateRequest = applyProfileDefaults(rawRequest, profile.defaults);
    }

    const preflightCa = profile.caId ? await certificateAuthorityDAL.findByIdWithAssociatedCa(profile.caId) : undefined;
    const orderCaType = preflightCa?.externalCa?.type as CaType | undefined;
    certificateRequest.subjectAlternativeNames = applyCommonNameDefaultSan({
      defaults: profile.defaults,
      enrollmentType: EnrollmentType.API,
      commonName: certificateRequest.commonName,
      subjectAlternativeNames: certificateRequest.subjectAlternativeNames,
      requestedSubjectAlternativeNames: certificateOrder.csr
        ? certificateRequest.subjectAlternativeNames
        : (certificateOrder.altNames ?? []),
      isCsrSignedAsSent: Boolean(certificateOrder.csr) && caSignsCsrAsSent(orderCaType)
    }).subjectAlternativeNames;
    if (!certificateOrder.csr) {
      if (certificateRequest.subjectAlternativeNames) {
        certificateRequest.subjectAlternativeNames = toAsciiSans(certificateRequest.subjectAlternativeNames);
      }
      if (certificateRequest.domainComponents) {
        certificateRequest.domainComponents = toAsciiDomainComponents(certificateRequest.domainComponents);
      }
    }
    if (preflightCa) {
      assertCaInProfileProject(preflightCa, profile);
    }
    if (preflightCa?.externalCa && (certificateOrder.notBefore || certificateOrder.notAfter)) {
      throw new BadRequestError({
        message: `This profile's certificate authority sets the validity dates itself, so it doesn't accept notBefore or notAfter. ${describeExternalCaValidityRetry(
          {
            caType: preflightCa.externalCa.type as CaType,
            profileDefaultTtlDays: profile.defaults?.ttlDays
          }
        )}`
      });
    }

    // Check if this is a CA certificate request (either explicit basicConstraints or keyCertSign in key usages)
    // Per RFC 5280, keyCertSign implies CA certificate. Some clients (like cert-manager) only send keyCertSign without basicConstraints.
    const orderCsrHasKeyCertSign = certificateRequest.keyUsages?.includes(CertKeyUsageType.KEY_CERT_SIGN) ?? false;
    const orderWantsCaCertificate = certificateRequest.basicConstraints?.isCA || orderCsrHasKeyCertSign;
    if (orderWantsCaCertificate) {
      if (preflightCa?.externalCa?.type !== CaType.AWS_PCA && preflightCa?.externalCa?.type !== CaType.GCP_CAS) {
        throw new BadRequestError({
          message: "CA certificate issuance is not supported for this external certificate authority."
        });
      }

      certificateRequest.basicConstraints = {
        isCA: true,
        pathLength: certificateRequest.basicConstraints?.pathLength
      };
    }

    const orderEffectiveTtl =
      caAllowsOrderWithoutTtl(orderCaType) && !certificateOrder.validity?.ttl && !profile.defaults?.ttlDays
        ? undefined
        : resolveEffectiveTtl({
            requestTtl: certificateOrder.validity?.ttl,
            profileDefaultTtlDays: profile.defaults?.ttlDays,
            flowDefaultTtl: ""
          });
    // Read before converting domain components: the merged request holds the CSR's own, and a
    // non-ASCII one should get the signed-CSR error naming its punycode form, not a conversion error.
    const orderEncodedNames = certificateOrder.csr ? extractCsrEncodedNames(certificateOrder.csr) : undefined;
    const mappedCertificateRequest = mapEnumsForValidation(withAsciiDomainComponents(certificateRequest));

    if (certificateOrder.csr) {
      mappedCertificateRequest.keyAlgorithm = extractedKeyAlgorithm;
      mappedCertificateRequest.signatureAlgorithm = extractedSignatureAlgorithm;
    }

    // Not recorded here: the issuance queue creates the certificate later, once the external CA
    // responds, so the cached count picks it up on its next refresh.
    await validateCertificateRequestLicense({
      request: mappedCertificateRequest,
      altNames: (mappedCertificateRequest.subjectAlternativeNames ?? []).map((san) => san.value).join(","),
      projectId: profile.projectId,
      projectDAL,
      licenseService,
      quotaDeps: $quotaDeps,
      applicationId,
      profileId: profile.id,
      certificateDAL
    });

    assertKeyIssuable({
      caName: preflightCa?.name,
      caKeyAlgorithm: preflightCa?.internalCa?.keyAlgorithm,
      keyAlgorithm: mappedCertificateRequest.keyAlgorithm,
      keyUsages: mappedCertificateRequest.keyUsages,
      isSelfSigned: !profile.caId
    });

    const validationResult = await certificatePolicyService.validateCertificateRequest(
      profile.certificatePolicyId,
      mappedCertificateRequest,
      {
        profileCustomExtensions: profile.defaults?.customExtensions,
        ...(orderEncodedNames && { encodedNames: orderEncodedNames })
      }
    );

    if (!validationResult.isValid) {
      throw new BadRequestError({
        message: describePolicyViolations(validationResult.errors)
      });
    }

    // ACM pre-flight validation runs before the approval branch so bad inputs (e.g., a TTL that
    // isn't ACM's fixed 198 days) are rejected at submit time rather than after the approver has
    // already approved a request that's guaranteed to fail downstream.
    const orderCustomExtensions = validationResult.resolvedCustomExtensions;

    if (orderCustomExtensions?.length && preflightCa) {
      const preflightCaType = (preflightCa.externalCa?.type ?? CaType.INTERNAL) as CaType;
      assertCaSupportsCustomExtensions(preflightCaType, orderCustomExtensions.length);

      if (preflightCaType === CaType.AWS_PCA) {
        assertAwsPcaCustomExtensionLimit(orderCustomExtensions.length);
      }
    }

    if (preflightCa?.externalCa?.type === CaType.AWS_ACM_PUBLIC_CA) {
      validateAcmIssuanceInputs({
        csr: certificateOrder.csr,
        keyAlgorithm: certificateOrder.keyAlgorithm,
        altNames: certificateRequest.subjectAlternativeNames,
        ttl: orderEffectiveTtl,
        notBefore: certificateOrder.notBefore,
        notAfter: certificateOrder.notAfter,
        organization: certificateRequest.organization,
        organizationalUnit: certificateRequest.organizationalUnit,
        country: certificateRequest.country,
        state: certificateRequest.state,
        locality: certificateRequest.locality
      });
    }

    validateExternalCaIssuanceInputs(preflightCa?.externalCa?.type as CaType | undefined, {
      csr: certificateOrder.csr,
      keyAlgorithm: certificateRequest.keyAlgorithm,
      altNames: certificateRequest.subjectAlternativeNames,
      commonName: certificateRequest.commonName,
      ttl: orderEffectiveTtl
    });

    if (preflightCa?.externalCa?.type === CaType.AWS_PCA) {
      validateAwsPcaCaIssuanceInputs({ basicConstraints: certificateRequest.basicConstraints });
    }

    const approvalPolicy = await matchCertificateRequestApprovalPolicy(
      { approvalPolicyService, approvalPolicyDAL },
      { projectId: profile.projectId, profileName: profile.slug, applicationId, actor }
    );
    const resourceLimits = await getResourceLimits(licenseService, actorOrgId);

    if (approvalPolicy) {
      const { requesterName, requesterEmail } = await resolveRequesterInfo(actor, actorId, EnrollmentType.API);

      const {
        certificateRequestId: certRequestId,
        approvalRequestId,
        notifyApprovers
      } = await certificateRequestDAL.transaction((tx) =>
        holdCertificateRequestForApproval(
          { certificateRequestDAL, approvalPolicyService },
          {
            approvalPolicy,
            projectId: profile.projectId,
            organizationId: actorOrgId,
            createCertificateRequest: async () => {
              // Explicitly set createdAt to ensure millisecond precision matches when used in composite FK references
              const certRequestCreatedAt = new Date();
              const certRequest = await certificateRequestDAL.create(
                {
                  projectId: profile.projectId,
                  profileId: profile.id,
                  caId: profile.caId ?? null,
                  applicationId: applicationId ?? null,
                  csr: certificateOrder.csr || null,
                  // Subject and algorithms come from `certificateRequest`, not the raw order: with a BYO CSR
                  // the request body carries none of them, and issuance after approval reads this row.
                  commonName: certificateRequest.commonName || null,
                  altNames: certificateRequest.subjectAlternativeNames
                    ? JSON.stringify(certificateRequest.subjectAlternativeNames)
                    : null,
                  keyUsages: convertKeyUsageArrayToLegacy(certificateRequest.keyUsages) || [],
                  extendedKeyUsages: convertExtendedKeyUsageArrayToLegacy(certificateRequest.extendedKeyUsages) || [],
                  notBefore: certificateOrder.notBefore || null,
                  notAfter: certificateOrder.notAfter || null,
                  keyAlgorithm: extractedKeyAlgorithm || certificateRequest.keyAlgorithm || null,
                  signatureAlgorithm: extractedSignatureAlgorithm || certificateRequest.signatureAlgorithm || null,
                  ttl: orderEffectiveTtl || null,
                  metadata: certificateOrder.template ? JSON.stringify({ template: certificateOrder.template }) : null,
                  organization: certificateRequest.organization || null,
                  organizationalUnit: certificateRequest.organizationalUnit || null,
                  country: certificateRequest.country || null,
                  state: certificateRequest.state || null,
                  locality: certificateRequest.locality || null,
                  domainComponents: certificateRequest.domainComponents
                    ? certificateRequest.domainComponents.join(",")
                    : null,
                  enrollmentType: EnrollmentType.API,
                  status: CertificateRequestStatus.PENDING_APPROVAL,
                  // Issuance after approval reads this row, not the approval payload.
                  basicConstraints: certificateRequest.basicConstraints
                    ? JSON.stringify(certificateRequest.basicConstraints)
                    : null,
                  customExtensions: orderCustomExtensions ? JSON.stringify(orderCustomExtensions) : null,
                  createdAt: certRequestCreatedAt
                } as Parameters<typeof certificateRequestDAL.create>[0] & { createdAt: Date },
                tx
              );

              if (metadata && metadata.length > 0) {
                await insertMetadataForCertificateRequest(resourceMetadataDAL, {
                  metadata,
                  certificateRequestId: certRequest.id,
                  certificateRequestCreatedAt: certRequest.createdAt,
                  orgId: actorOrgId,
                  tx
                });
              }

              return certRequest;
            },
            requestData: {
              profileId,
              profileName: profile.slug,
              // What the approver reviews has to be what gets issued, so this reads the same resolved
              // request the row above persists rather than the raw order.
              certificateRequest: {
                commonName: certificateRequest.commonName,
                organization: certificateRequest.organization,
                organizationalUnit: certificateRequest.organizationalUnit,
                country: certificateRequest.country,
                state: certificateRequest.state,
                locality: certificateRequest.locality,
                domainComponents: certificateRequest.domainComponents,
                keyUsages: certificateRequest.keyUsages as string[] | undefined,
                extendedKeyUsages: certificateRequest.extendedKeyUsages as string[] | undefined,
                altNames: certificateRequest.subjectAlternativeNames,
                validity: certificateOrder.validity,
                notBefore: certificateOrder.notBefore?.toISOString(),
                notAfter: certificateOrder.notAfter?.toISOString(),
                signatureAlgorithm: extractedSignatureAlgorithm || certificateRequest.signatureAlgorithm,
                keyAlgorithm: extractedKeyAlgorithm || certificateRequest.keyAlgorithm,
                basicConstraints: certificateRequest.basicConstraints
              }
            },
            justification: `Certificate order request for ${certificateOrder.commonName || profile.slug}`,
            requester: { actor, actorId, name: requesterName, email: requesterEmail },
            resourceLimits,
            tx
          }
        )
      );

      await notifyApprovers();

      logger.info(
        {
          certificateRequestId: certRequestId,
          approvalRequestId,
          profileId,
          profileName: profile.slug
        },
        "Certificate order request requires approval"
      );

      return {
        status: CertificateRequestStatus.PENDING_APPROVAL,
        certificateRequestId: certRequestId,
        message: "Certificate order request requires approval",
        projectId: profile.projectId,
        profileName: profile.slug,
        commonName: certificateOrder.commonName,
        applicationId,
        applicationName
      };
    }

    if (!profile.caId) {
      throw new BadRequestError({
        message: `Certificate profile '${profile.slug}' issues self-signed certificates, which cannot be ordered. Use a profile with an external certificate authority.`
      });
    }

    const ca = await certificateAuthorityDAL.findByIdWithAssociatedCa(profile.caId);

    assertCaInProfileProject(ca, profile);

    const caType = (ca.externalCa?.type as CaType) ?? CaType.INTERNAL;

    if (caType === CaType.INTERNAL) {
      throw new BadRequestError({
        message:
          "Certificate ordering is only for external certificate authorities, and this profile uses an internal one. Issue the certificate instead."
      });
    }

    if (caUsesExternalIssuanceQueue(caType)) {
      // Pre-flight validation for ACM — reject bad inputs synchronously so the user
      // gets a 400 on submit rather than a FAILED request row after the job runs.
      if (caType === CaType.AWS_ACM_PUBLIC_CA) {
        validateAcmIssuanceInputs({
          csr: certificateOrder.csr,
          keyAlgorithm: certificateOrder.keyAlgorithm,
          altNames: certificateRequest.subjectAlternativeNames,
          ttl: orderEffectiveTtl,
          notBefore: certificateOrder.notBefore,
          notAfter: certificateOrder.notAfter,
          organization: certificateRequest.organization,
          organizationalUnit: certificateRequest.organizationalUnit,
          country: certificateRequest.country,
          state: certificateRequest.state,
          locality: certificateRequest.locality
        });
      }

      const orderId = randomUUID();

      await assertPendingCertificateRequestsLimit({ resourceLimits, certificateRequestDAL, orgId: actorOrgId });

      const certRequest = await certificateRequestService.createCertificateRequest({
        internal: true,
        projectId: profile.projectId,
        caId: ca.id,
        profileId: profile.id,
        applicationId,
        csr: certificateOrder.csr,
        commonName: certificateRequest.commonName || "",
        keyUsages: convertKeyUsageArrayToLegacy(certificateRequest.keyUsages) || [],
        extendedKeyUsages: convertExtendedKeyUsageArrayToLegacy(certificateRequest.extendedKeyUsages) || [],
        keyAlgorithm: certificateRequest.keyAlgorithm || "",
        signatureAlgorithm: certificateRequest.signatureAlgorithm || "",
        altNames: certificateRequest.subjectAlternativeNames,
        notBefore: certificateRequest.notBefore,
        notAfter: certificateRequest.notAfter,
        status: CertificateRequestStatus.PENDING,
        customExtensions: orderCustomExtensions,
        ttl: orderEffectiveTtl,
        enrollmentType: EnrollmentType.API,
        organization: certificateRequest.organization,
        organizationalUnit: certificateRequest.organizationalUnit,
        country: certificateRequest.country,
        state: certificateRequest.state,
        locality: certificateRequest.locality,
        domainComponents: certificateRequest.domainComponents,
        basicConstraints: certificateRequest.basicConstraints
      });

      if (metadata && metadata.length > 0) {
        await insertMetadataForCertificateRequest(resourceMetadataDAL, {
          metadata,
          certificateRequestId: certRequest.id,
          certificateRequestCreatedAt: certRequest.createdAt,
          orgId: actorOrgId
        });
      }

      await certificateIssuanceQueue.queueCertificateIssuance({
        certificateId: orderId,
        profileId: profile.id,
        caId: profile.caId || "",
        caType,
        ttl: orderEffectiveTtl,
        signatureAlgorithm: certificateRequest.signatureAlgorithm || "",
        keyAlgorithm: certificateRequest.keyAlgorithm || "",
        commonName: certificateRequest.commonName || "",
        altNames:
          certificateRequest.subjectAlternativeNames?.map((san) => ({ type: san.type, value: san.value })) || [],
        keyUsages: convertKeyUsageArrayToLegacy(certificateRequest.keyUsages) || [],
        extendedKeyUsages: convertExtendedKeyUsageArrayToLegacy(certificateRequest.extendedKeyUsages) || [],
        certificateRequestId: certRequest.id,
        csr: certificateOrder.csr,
        organization: certificateRequest.organization,
        organizationalUnit: certificateRequest.organizationalUnit,
        country: certificateRequest.country,
        state: certificateRequest.state,
        locality: certificateRequest.locality,
        basicConstraints: certificateRequest.basicConstraints,
        customExtensions: orderCustomExtensions,
        ...(applicationId && { applicationId })
      });

      return {
        status: CertificateRequestStatus.PENDING,
        certificateRequestId: certRequest.id,
        projectId: certRequest.projectId,
        profileName: profile.slug,
        applicationId,
        applicationName
      };
    }

    throw new BadRequestError({
      message: `Certificate ordering is not supported for certificate authority type '${caType}'. Use a profile with an external certificate authority.`
    });
  };

  const updateCertificate = async ({ certificateId, metadata, actor }: TUpdateCertificateDTO) => {
    const certificate = await certificateDAL.findById(certificateId);
    if (!certificate) {
      throw certificateNotFoundError({ id: certificateId });
    }
    await assertPkiResourceInActorOrg({
      projectDAL,
      projectId: certificate.projectId,
      actorOrgId: actor.org.id,
      notFoundError: () => certificateNotFoundError({ id: certificateId })
    });

    const { projectPermission } = await assertCanEditCertificate({
      certificate,
      actor,
      projectPermissionService,
      applicationPermissionService,
      resourceMetadataDAL
    });

    assertCertificateNotDeleted(certificate);

    if (metadata && projectPermission) {
      assertCanEditCertificateResult({
        projectPermission,
        commonName: certificate.commonName,
        altNames: certificate.altNames?.split(",").map((s) => s.trim()),
        serialNumber: certificate.serialNumber,
        metadata
      });
    }

    let updatedMetadata: Array<{ key: string; value: string }> = [];

    if (metadata) {
      await certificateDAL.transaction(async (tx) => {
        const lockedCertificate = await certificateDAL.findByIdForShare(certificateId, tx);
        if (!lockedCertificate) {
          throw certificateNotFoundError({ id: certificateId });
        }
        assertCertificateNotDeleted(lockedCertificate);
        await resourceMetadataDAL.delete({ certificateId }, tx);
        await insertMetadataForCertificate(resourceMetadataDAL, {
          metadata,
          certificateId,
          orgId: actor.org.id,
          tx
        });
      });
      updatedMetadata = metadata;

      if (certificate.applicationId) {
        await queueCertificateFilterReconcile(certificateId, certificate.applicationId, pkiSyncQueue);
      }
    }

    return {
      metadata: updatedMetadata,
      projectId: certificate.projectId,
      commonName: certificate.commonName,
      applicationId: certificate.applicationId ?? null,
      applicationName: certificate.applicationId
        ? ((await pkiApplicationDAL.findById(certificate.applicationId))?.name ?? null)
        : null
    };
  };

  const renewalService = certificateRenewalServiceFactory({
    certificateDAL,
    certificateBodyDAL,
    certificateSecretDAL,
    certificateAuthorityDAL,
    certificateProfileDAL,
    certificatePolicyService,
    internalCaService,
    projectPermissionService,
    applicationPermissionService,
    certificateSyncDAL,
    pkiSyncDAL,
    pkiSyncQueue,
    kmsDataKeyService,
    kmsKeyService,
    projectDAL,
    certificateIssuanceQueue,
    certificateRequestService,
    certificateRequestDAL,
    resourceMetadataDAL,
    pkiAlertV2Queue,
    certificateAlertEventEmitter,
    pkiApplicationProfileDAL,
    pkiApplicationDAL,
    apiEnrollmentConfigDAL,
    licenseService,
    quotaDeps: $quotaDeps,
    recordQuotaUsage: $recordQuotaUsage,
    resolveApplicationIdForProfile: $resolveApplicationIdForProfile,
    reportCertificateIssued: $reportCertificateIssued,
    resolveRequesterInfo,
    approvalPolicyService,
    approvalPolicyDAL,
    userDAL,
    machineIdentityService
  });

  const issueCertificateFromProfile = async (dto: TIssueCertificateFromProfileDTO) => {
    try {
      return await $issueCertificateFromProfile(dto);
    } catch (error) {
      await $recordIssuanceFailure({
        auditLogInfo: dto.auditLogInfo,
        actorOrgId: flatActorOfCaller(dto).actorOrgId,
        profileId: dto.profileId,
        error,
        metadata: {
          operation: CertificateIssuanceOperation.ISSUE,
          enrollmentType: EnrollmentType.API,
          commonName: dto.certificateRequest.commonName,
          applicationId: dto.applicationId
        }
      });
      throw error;
    }
  };

  const signCertificateFromProfile = async (dto: TSignCertificateFromProfileDTO) => {
    try {
      return await $signCertificateFromProfile(dto);
    } catch (error) {
      await $recordIssuanceFailure({
        auditLogInfo: dto.auditLogInfo,
        actorOrgId: flatActorOfCaller(dto).actorOrgId,
        profileId: dto.profileId,
        error,
        metadata: {
          operation: dto.issuanceOperation ?? CertificateIssuanceOperation.SIGN,
          enrollmentType: dto.enrollmentType,
          originalCertificateId: dto.originalCertificateId,
          commonName: dto.issuerNameOverride?.commonName ?? $commonNameFromCsr(dto.csr),
          applicationId: dto.applicationId
        }
      });
      throw error;
    }
  };

  const orderCertificate = async (dto: TOrderCertificateFromProfileDTO) => {
    try {
      return await $orderCertificate(dto);
    } catch (error) {
      await $recordIssuanceFailure({
        auditLogInfo: dto.auditLogInfo,
        actorOrgId: flatActorOfCaller(dto).actorOrgId,
        profileId: dto.profileId,
        error,
        metadata: {
          operation: CertificateIssuanceOperation.ORDER,
          enrollmentType: EnrollmentType.API,
          commonName: dto.certificateOrder.commonName || $commonNameFromCsr(dto.certificateOrder.csr),
          applicationId: dto.applicationId
        }
      });
      throw error;
    }
  };

  const requestCertificate = async ({
    actor,
    auditLogInfo,
    profileId,
    applicationId,
    csr,
    attributes,
    metadata,
    removeRootsFromChain
  }: TRequestCertificateDTO) => {
    if (csr && attributes?.customExtensions?.length) {
      throw new BadRequestError({ message: CUSTOM_EXTENSIONS_WITH_CSR_ERROR_MESSAGE });
    }

    const profile = await certificateProfileService.getProfileById({ actor, profileId });

    let useOrderFlow = false;
    if (profile.caId) {
      const ca = await certificateAuthorityDAL.findByIdWithAssociatedCa(profile.caId);
      useOrderFlow = ((ca.externalCa?.type as CaType) ?? CaType.INTERNAL) !== CaType.INTERNAL;
    }

    const notBefore = attributes?.notBefore ? new Date(attributes.notBefore) : undefined;
    const notAfter = attributes?.notAfter ? new Date(attributes.notAfter) : undefined;

    if (useOrderFlow) {
      const data = await orderCertificate({
        actor,
        auditLogInfo,
        profileId,
        applicationId,
        certificateOrder: {
          altNames: attributes?.altNames || [],
          validity: { ttl: attributes?.ttl || "" },
          ...(attributes?.commonName !== undefined && { commonName: attributes.commonName ?? undefined }),
          keyUsages: attributes?.keyUsages,
          extendedKeyUsages: attributes?.extendedKeyUsages,
          notBefore,
          notAfter,
          signatureAlgorithm: attributes?.signatureAlgorithm,
          keyAlgorithm: attributes?.keyAlgorithm,
          csr,
          basicConstraints: attributes?.basicConstraints,
          organization: attributes?.organization ?? undefined,
          organizationalUnit: attributes?.organizationalUnit ?? undefined,
          country: attributes?.country ?? undefined,
          state: attributes?.state ?? undefined,
          locality: attributes?.locality ?? undefined,
          customExtensions: attributes?.customExtensions
        },
        metadata,
        removeRootsFromChain
      });
      const auditEvent: TCreateAuditLogDTO["event"] = {
        type: EventType.ORDER_CERTIFICATE_FROM_PROFILE,
        metadata: {
          certificateProfileId: profileId,
          certificateRequestId: data.certificateRequestId,
          commonName: data.commonName || attributes?.commonName || "",
          profileName: data.profileName,
          status: data.status,
          ...(data.serialNumber && { serialNumber: data.serialNumber }),
          ...(applicationId && { applicationId }),
          ...(data.applicationName && { applicationName: data.applicationName })
        }
      };
      return { ...data, auditEvent };
    }

    if (csr) {
      const extractedCsrData = extractCertificateRequestFromCSR(csr);
      const data = await signCertificateFromProfile({
        actor,
        auditLogInfo,
        profileId,
        applicationId,
        csr,
        validity: { ttl: attributes?.ttl || "" },
        notBefore,
        notAfter,
        enrollmentType: EnrollmentType.API,
        metadata,
        removeRootsFromChain,
        basicConstraints: attributes?.basicConstraints
      });
      const auditEvent: TCreateAuditLogDTO["event"] = {
        type: EventType.SIGN_CERTIFICATE_FROM_PROFILE,
        metadata: {
          certificateProfileId: profileId,
          certificateId: data.certificateId || "",
          certificateRequestId: data.certificateRequestId,
          profileName: data.profileName,
          commonName: extractedCsrData.commonName || "",
          status: data.status,
          ...(data.serialNumber && { serialNumber: data.serialNumber }),
          ...(applicationId && { applicationId }),
          ...(data.applicationName && { applicationName: data.applicationName })
        }
      };
      return { ...data, auditEvent };
    }

    const certificateRequest: TIssueCertificateFromProfileDTO["certificateRequest"] = {
      keyUsages: attributes?.keyUsages,
      extendedKeyUsages: attributes?.extendedKeyUsages,
      altNames: attributes?.altNames,
      validity: { ttl: attributes?.ttl || "" },
      notBefore,
      notAfter,
      signatureAlgorithm: attributes?.signatureAlgorithm,
      keyAlgorithm: attributes?.keyAlgorithm,
      basicConstraints: attributes?.basicConstraints,
      customExtensions: attributes?.customExtensions
    };

    // Only include subject fields when explicitly provided (null or string).
    // Omitting the key lets applyProfileDefaults use the profile default.
    // Sending null (converted to undefined here) signals "clear the default".
    const subjectFields = ["commonName", "organization", "organizationalUnit", "country", "state", "locality"] as const;
    for (const field of subjectFields) {
      if (attributes?.[field] !== undefined) {
        certificateRequest[field] = attributes[field] ?? undefined;
      }
    }
    // Domain components are multi-valued; only include when the request explicitly provides a non-empty list.
    if (attributes?.domainComponents && attributes.domainComponents.length > 0) {
      certificateRequest.domainComponents = attributes.domainComponents;
    }

    const data = await issueCertificateFromProfile({
      actor,
      auditLogInfo,
      profileId,
      applicationId,
      certificateRequest: mapEnumsForValidation(certificateRequest),
      metadata,
      removeRootsFromChain
    });
    const auditEvent: TCreateAuditLogDTO["event"] = {
      type: EventType.ISSUE_CERTIFICATE_FROM_PROFILE,
      metadata: {
        certificateProfileId: profileId,
        certificateId: data.certificateId || "",
        certificateRequestId: data.certificateRequestId,
        commonName: attributes?.commonName || data.commonName || "",
        profileName: data.profileName,
        status: data.status,
        ...(data.serialNumber && { serialNumber: data.serialNumber }),
        ...(applicationId && { applicationId }),
        ...(data.applicationName && { applicationName: data.applicationName })
      }
    };
    return { ...data, auditEvent };
  };

  const renewCertificate = async (dto: TRenewCertificateInput) => {
    try {
      return await renewalService.renewCertificate(dto);
    } catch (error) {
      const certificate = dto.auditLogInfo
        ? await certificateDAL.findById(dto.certificateId).catch(() => undefined)
        : undefined;
      if (certificate) {
        await $recordIssuanceFailure({
          auditLogInfo: dto.auditLogInfo,
          actorOrgId: dto.actor?.org.id ?? "",
          projectId: certificate.projectId,
          profileId: certificate.profileId,
          error,
          metadata: {
            operation: CertificateIssuanceOperation.RENEW,
            enrollmentType: EnrollmentType.API,
            originalCertificateId: certificate.id,
            commonName: certificate.commonName,
            caId: certificate.caId,
            applicationId: certificate.applicationId
          }
        });
      }
      throw error;
    }
  };

  return {
    ...renewalService,
    renewCertificate,
    issueCertificateFromProfile,
    signCertificateFromProfile,
    orderCertificate,
    requestCertificate,
    updateCertificate
  };
};
