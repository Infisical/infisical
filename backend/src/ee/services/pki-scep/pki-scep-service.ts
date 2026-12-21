import * as x509 from "@peculiar/x509";
import { randomBytes } from "crypto";
import { Knex } from "knex";

import { ProjectType } from "@app/db/schemas";
import {
  TApplicationPermissionService,
  TCertManagerService,
  ApplicationEnrollmentPermissionActions,
  ApplicationPermissionSub
} from "@app/domains/certificates/cert-manager/ce/module";
import { TConnectionAccessService } from "@app/domains/platform/app-connections/ce/module";
import { TKmsDataKeyService, TKmsKeyService } from "@app/domains/platform/kms-core/ce/module";
import { PlanFeature, TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  ProjectPermissionCertificateProfileActions,
  ProjectPermissionSub,
  TProjectPermissionService
} from "@app/domains/platform/projects/ce/module";
import { TKeyStoreFactory } from "@app/keystore/keystore";
import { ActorType } from "@app/lib/auth/actor-types";
import { extractX509CertFromChain } from "@app/lib/certificates/extract-certificate";
import { crypto } from "@app/lib/crypto/cryptography";
import { BadRequestError, NotFoundError } from "@app/lib/errors";
import { asNonSharedBuffer } from "@app/lib/fn";
import { logger } from "@app/lib/logger";
import { getResourceLimits } from "@app/lib/resource-limits";
import { TApprovalPolicyDALFactory } from "@app/services/approval-policy/approval-policy-dal";
import { CertRequestPolicyOperation } from "@app/services/approval-policy/approval-policy-enums";
import { TApprovalPolicyServiceFactory } from "@app/services/approval-policy/approval-policy-service";
import { TCertificateAuthorityCertDALFactory } from "@app/services/certificate-authority/certificate-authority-cert-dal";
import { TCertificateAuthorityDALFactory } from "@app/services/certificate-authority/certificate-authority-dal";
import { CaType } from "@app/services/certificate-authority/certificate-authority-enums";
import { assertCaInProfileProject } from "@app/services/certificate-authority/certificate-authority-fns";
import {
  assertCaSupportsCustomExtensions,
  caSignsCsrAsSent
} from "@app/services/certificate-authority/certificate-authority-maps";
import { TCertificateIssuanceQueueFactory } from "@app/services/certificate-authority/certificate-issuance-queue";
import {
  CertificateIssuanceOperation,
  CertSubjectAlternativeNameType
} from "@app/services/certificate-common/certificate-constants";
import {
  assertCsrKeyIssuable,
  extractAlgorithmsFromCSR,
  extractCertificateRequestFromCSR,
  extractCsrEncodedNames,
  parseCsr
} from "@app/services/certificate-common/certificate-csr-utils";
import { withAsciiDomainComponents } from "@app/services/certificate-common/certificate-idn-fns";
import { recordCertificateIssuanceFailure } from "@app/services/certificate-common/certificate-issuance-audit-fns";
import {
  assertPendingCertificateRequestsLimit,
  replacesLiveCertificate
} from "@app/services/certificate-common/certificate-quota-fns";
import { validateCertificateRequestLicense } from "@app/services/certificate-common/certificate-utils";
import { TCertificatePolicyDALFactory } from "@app/services/certificate-policy/certificate-policy-dal";
import { describePolicyViolations } from "@app/services/certificate-policy/certificate-policy-fns";
import { TCertificatePolicyServiceFactory } from "@app/services/certificate-policy/certificate-policy-service";
import { TCertificateProfileDALFactory } from "@app/services/certificate-profile/certificate-profile-dal";
import { EnrollmentType } from "@app/services/certificate-profile/certificate-profile-types";
import {
  assertNoRenewalAwaitingApproval,
  holdCertificateRequestForApproval,
  matchCertificateRequestApprovalPolicy,
  RenewalAwaitingApprovalError
} from "@app/services/certificate-request/certificate-request-approval-fns";
import { TCertificateRequestDALFactory } from "@app/services/certificate-request/certificate-request-dal";
import { TCertificateRequestServiceFactory } from "@app/services/certificate-request/certificate-request-service";
import { CertificateRequestStatus } from "@app/services/certificate-request/certificate-request-types";
import {
  applyCommonNameDefaultSan,
  applyProfileDefaults,
  getCommonNameCopySubjectAltNames,
  getSubjectAltNameTypes,
  resolveEffectiveTtl,
  toCommonNameDefaults
} from "@app/services/certificate-v3/certificate-v3-fns";
import { TCertificateV3ServiceFactory } from "@app/services/certificate-v3/certificate-v3-service";
import { TCertificateBodyDALFactory } from "@app/services/certificate/certificate-body-dal";
import { TCertificateDALFactory } from "@app/services/certificate/certificate-dal";
import { getRenewedCertificateName } from "@app/services/certificate/certificate-fns";
import { CertStatus } from "@app/services/certificate/certificate-types";
import { TScepEnrollmentConfigDALFactory } from "@app/services/enrollment-config/scep-enrollment-config-dal";
import { TPkiApplicationDALFactory } from "@app/services/pki-application/pki-application-dal";
import { TPkiApplicationProfileDALFactory } from "@app/services/pki-application/pki-application-profile-dal";
import { TProjectDALFactory } from "@app/services/project/project-dal";

import { EventType, TAuditLogServiceFactory } from "../audit-log/audit-log-types";
import { convertRawCertsToPkcs7 } from "../certificate-est/certificate-est-fns";
import { getScepValidationHandler, IScepValidationHandler, ScepChallengeType } from "./challenge";
import { TScepDynamicChallengeDALFactory } from "./pki-scep-dynamic-challenge-dal";
import {
  evaluateScepRenewalAuthorization,
  extractScepChallengePassword,
  getScepCapabilities,
  inspectScepCa,
  isSignerCertIssuedByCa,
  ScepRenewalDenyReason,
  TScepRenewalAuthResult
} from "./pki-scep-fns";
import { buildCertRepFailure, buildCertRepPending, buildCertRepSuccess } from "./pki-scep-message-builder";
import { parseScepMessage } from "./pki-scep-message-parser";
import { TScepTransactionDALFactory } from "./pki-scep-transaction-dal";
import {
  ScepEnrollmentStatus,
  ScepFailInfo,
  ScepIssuanceStatus,
  ScepMessageType,
  TGenerateDynamicChallengeDTO,
  TGetCaCapsDTO,
  TGetCaCertDTO,
  THandlePkiOperationDTO,
  TParsedScepMessage
} from "./pki-scep-types";

type TPkiScepServiceFactoryDep = {
  certificateV3Service: Pick<TCertificateV3ServiceFactory, "signCertificateFromProfile">;
  certificateProfileDAL: Pick<TCertificateProfileDALFactory, "findByIdWithConfigs">;
  scepEnrollmentConfigDAL: Pick<TScepEnrollmentConfigDALFactory, "findById">;
  scepDynamicChallengeDAL: TScepDynamicChallengeDALFactory;
  scepTransactionDAL: TScepTransactionDALFactory;
  certificateDAL: Pick<
    TCertificateDALFactory,
    | "findOne"
    | "findById"
    | "findOneLiveFirst"
    | "findByIdForUpdate"
    | "transaction"
    | "primaryNode"
    | "hasRenewalAwaitingApproval"
    | "findCertificateRequestIdsOfRenewalsAwaitingApproval"
    | "countByApplication"
    | "countByProfileWithoutApplication"
  >;
  certificateAuthorityDAL: Pick<TCertificateAuthorityDALFactory, "findById" | "findByIdWithAssociatedCa">;
  certificateAuthorityCertDAL: Pick<TCertificateAuthorityCertDALFactory, "find" | "findById">;
  certificateRequestDAL: Pick<
    TCertificateRequestDALFactory,
    "findById" | "find" | "updateById" | "transaction" | "countPendingInOrgTree"
  >;
  certificateBodyDAL: Pick<TCertificateBodyDALFactory, "findOne">;
  projectDAL: Pick<TProjectDALFactory, "findOne" | "findById">;
  kmsDataKeyService: TKmsDataKeyService;
  kmsKeyService: TKmsKeyService;
  connectionAccessService: Pick<TConnectionAccessService, "findById" | "reveal" | "saveRefreshedCredentials">;
  keyStore: Pick<TKeyStoreFactory, "getItem" | "setItemWithExpiry" | "deleteItem">;
  licenseService: TLicenseService;
  certManagerService: TCertManagerService;
  certificatePolicyDAL: Pick<TCertificatePolicyDALFactory, "findById">;
  certificatePolicyService: Pick<TCertificatePolicyServiceFactory, "validateCertificateRequest">;
  certificateRequestService: Pick<TCertificateRequestServiceFactory, "createCertificateRequest">;
  certificateIssuanceQueue: Pick<TCertificateIssuanceQueueFactory, "queueCertificateIssuance">;
  auditLogService: Pick<TAuditLogServiceFactory, "createAuditLog" | "createCollapsedAuditLog">;
  projectPermissionService: TProjectPermissionService;
  applicationPermissionService: TApplicationPermissionService;
  pkiApplicationProfileDAL: Pick<TPkiApplicationProfileDALFactory, "findOneByApplicationAndProfile">;
  pkiApplicationDAL: Pick<TPkiApplicationDALFactory, "findById">;
  approvalPolicyService: Pick<TApprovalPolicyServiceFactory, "matchPolicy" | "createRequestFromPolicy">;
  approvalPolicyDAL: Pick<TApprovalPolicyDALFactory, "findStepsByPolicyId">;
};

export type TPkiScepServiceFactory = ReturnType<typeof pkiScepServiceFactory>;

const SCEP_TRANSACTION_EXPIRY_HOURS = 24;
const SCEP_APPROVAL_TRANSACTION_EXPIRY_HOURS = 31 * 24;

const SCEP_ISSUANCE_NOTIFICATION_FAILED = "Failed to notify the SCEP validation provider of the issued certificate.";

export const pkiScepServiceFactory = ({
  certificateV3Service,
  certificateProfileDAL,
  scepEnrollmentConfigDAL,
  scepDynamicChallengeDAL,
  scepTransactionDAL,
  certificateDAL,
  certificateAuthorityDAL,
  certificateAuthorityCertDAL,
  certificateRequestDAL,
  certificateBodyDAL,
  projectDAL,
  kmsDataKeyService,
  kmsKeyService,
  connectionAccessService,
  keyStore,
  licenseService,
  certManagerService,
  certificatePolicyDAL,
  certificatePolicyService,
  certificateRequestService,
  certificateIssuanceQueue,
  auditLogService,
  projectPermissionService,
  applicationPermissionService,
  pkiApplicationProfileDAL,
  pkiApplicationDAL,
  approvalPolicyService,
  approvalPolicyDAL
}: TPkiScepServiceFactoryDep) => {
  const loadScepContext = async (profileId: string, applicationId?: string) => {
    const profile = await certificateProfileDAL.findByIdWithConfigs(profileId);
    if (!profile) {
      throw new NotFoundError({ message: "Certificate profile not found" });
    }

    if (!applicationId && profile.enrollmentType !== EnrollmentType.SCEP) {
      throw new BadRequestError({ message: "Profile is not configured for SCEP enrollment" });
    }

    let resolvedScepConfigId: string | null;
    if (applicationId) {
      const junction = await pkiApplicationProfileDAL.findOneByApplicationAndProfile(applicationId, profileId);
      if (!junction) {
        throw new NotFoundError({
          message: `Profile '${profileId}' is not attached to application '${applicationId}'.`
        });
      }
      resolvedScepConfigId = junction.scepConfigId ?? null;
    } else {
      resolvedScepConfigId = profile.scepConfigId ?? null;
    }

    if (!resolvedScepConfigId) {
      throw new BadRequestError({
        message: applicationId
          ? "SCEP enrollment is not configured for this profile on the Application."
          : "SCEP enrollment not configured for this profile"
      });
    }

    if (!profile.caId) {
      throw new BadRequestError({ message: "SCEP enrollment requires a Certificate Authority" });
    }

    const ca = await certificateAuthorityDAL.findByIdWithAssociatedCa(profile.caId);
    if (!ca) {
      throw new NotFoundError({ message: "Certificate Authority not found" });
    }
    assertCaInProfileProject(ca, profile);
    const caType: CaType = (ca.externalCa?.type as CaType) ?? CaType.INTERNAL;

    const scepConfig = await scepEnrollmentConfigDAL.findById(resolvedScepConfigId);
    if (!scepConfig) {
      throw new NotFoundError({ message: "SCEP configuration not found" });
    }

    const project = await projectDAL.findOne({ id: profile.projectId });
    if (!project) {
      throw new NotFoundError({ message: "Project not found" });
    }

    const plan = await licenseService.getPlan(project.orgId);
    if (!plan.has(PlanFeature.PkiScep)) {
      throw new BadRequestError({
        message: "Failed to perform SCEP operation due to plan restriction. Upgrade to the Enterprise plan."
      });
    }

    const { unsupportedReason: scepUnsupportedReason, activeCaCertChain } = await inspectScepCa(ca, {
      certificateAuthorityDAL,
      certificateAuthorityCertDAL,
      kmsDataKeyService,
      kmsKeyService
    });
    if (scepUnsupportedReason) {
      logger.warn(`SCEP request refused [profileId=${profileId}] [caId=${ca.id}]: ${scepUnsupportedReason}`);
      throw new BadRequestError({ message: "SCEP enrollment is not available for this profile." });
    }

    const certificateManagerKmsId = await kmsDataKeyService.getProjectCertificateKmsKeyId(profile.projectId);
    const kmsDecryptor = await kmsKeyService.decryptWithKmsKey({ kmsId: certificateManagerKmsId });
    const raPrivateKeyDer = await kmsDecryptor({ cipherTextBlob: scepConfig.encryptedRaPrivateKey });

    const raCert = new x509.X509Certificate(scepConfig.raCertificate);
    const raCertDer = Buffer.from(raCert.rawData);

    return { profile, scepConfig, project, ca, caType, raPrivateKeyDer, raCertDer, activeCaCertChain } as const;
  };

  const getCaCaps = async ({ profileId, applicationId }: TGetCaCapsDTO): Promise<string> => {
    const profile = await certificateProfileDAL.findByIdWithConfigs(profileId);
    if (!profile) {
      throw new NotFoundError({ message: "SCEP profile not found" });
    }
    if (!applicationId && profile.enrollmentType !== EnrollmentType.SCEP) {
      throw new NotFoundError({ message: "SCEP profile not found" });
    }

    let resolvedScepConfigId: string | null;
    if (applicationId) {
      const junction = await pkiApplicationProfileDAL.findOneByApplicationAndProfile(applicationId, profileId);
      if (!junction) {
        throw new NotFoundError({
          message: `Profile '${profileId}' is not attached to application '${applicationId}'.`
        });
      }
      resolvedScepConfigId = junction.scepConfigId ?? null;
    } else {
      resolvedScepConfigId = profile.scepConfigId ?? null;
    }

    let allowCertBasedRenewal = false;
    if (resolvedScepConfigId) {
      const scepConfig = await scepEnrollmentConfigDAL.findById(resolvedScepConfigId);
      allowCertBasedRenewal = scepConfig?.allowCertBasedRenewal ?? false;
    }

    return getScepCapabilities({ allowCertBasedRenewal });
  };

  const getCaCert = async ({ profileId, applicationId }: TGetCaCertDTO): Promise<Buffer> => {
    const { scepConfig, caType, activeCaCertChain } = await loadScepContext(profileId, applicationId);

    const raCert = new x509.X509Certificate(scepConfig.raCertificate);
    const rawCerts: ArrayBuffer[] = [raCert.rawData];

    // For internal CAs, include the CA certificate chain if configured.
    // External CAs don't have a local CA chain, so only the RA cert is returned.
    if (caType === CaType.INTERNAL && scepConfig.includeCaCertInResponse && activeCaCertChain) {
      const { caCert, caCertChain } = activeCaCertChain;

      const caCertObj = new x509.X509Certificate(caCert);
      rawCerts.push(caCertObj.rawData);

      if (caCertChain) {
        const chainCerts = extractX509CertFromChain(caCertChain);
        for (const cert of chainCerts) {
          rawCerts.push(new x509.X509Certificate(cert).rawData);
        }
      }
    }

    const base64Pkcs7 = convertRawCertsToPkcs7(rawCerts);
    return Buffer.from(base64Pkcs7, "base64");
  };

  type TScepContext = Awaited<ReturnType<typeof loadScepContext>>;

  const derToPem = (der: Buffer, label: string): string => {
    return x509.PemConverter.encode(asNonSharedBuffer(der), label);
  };

  const $getValidationHandler = (challengeType: string) =>
    getScepValidationHandler(challengeType as ScepChallengeType, {
      scepEnrollmentConfigDAL,
      scepDynamicChallengeDAL,
      connectionAccessService,
      kmsDataKeyService,
      keyStore
    });

  const $reportIssuedCertificate = async ({
    validationHandler,
    transactionId,
    csrDer,
    certificateDer,
    validationConnectionId
  }: {
    validationHandler: IScepValidationHandler;
    transactionId: string;
    csrDer: Buffer | null;
    certificateDer: Buffer;
    validationConnectionId?: string | null;
  }): Promise<{ canDeliver: boolean }> => {
    if (!validationHandler.reportIssued) return { canDeliver: true };

    if (!csrDer) {
      logger.error(`Cannot report SCEP issuance without the original CSR [transactionId=${transactionId}]`);
      return { canDeliver: !validationHandler.requiresIssuanceNotification };
    }

    try {
      await validationHandler.reportIssued({ transactionId, csrDer, certificateDer, validationConnectionId });
      return { canDeliver: true };
    } catch (reportErr) {
      logger.error(reportErr, `Failed to report SCEP issuance success [transactionId=${transactionId}]`);
      return { canDeliver: !validationHandler.requiresIssuanceNotification };
    }
  };

  const resolveIssuanceParams = async (profile: TScepContext["profile"]) => {
    const policy = profile.certificatePolicyId
      ? await certificatePolicyDAL.findById(profile.certificatePolicyId)
      : null;
    const ttl = resolveEffectiveTtl({
      requestTtl: undefined,
      profileDefaultTtlDays: profile.defaults?.ttlDays,
      policyMaxValidity: policy?.validity?.max,
      flowDefaultTtl: "90d"
    });
    return { ttl };
  };

  const handlePkiOperation = async ({
    profileId,
    message,
    clientIp,
    applicationId
  }: THandlePkiOperationDTO): Promise<Buffer> => {
    const { profile, scepConfig, project, caType, raPrivateKeyDer, raCertDer } = await loadScepContext(
      profileId,
      applicationId
    );

    const parsed = parseScepMessage(message, raPrivateKeyDer);

    switch (parsed.messageType) {
      case ScepMessageType.PKCSReq:
        // eslint-disable-next-line @typescript-eslint/no-use-before-define
        return handleEnrollment({
          profile,
          scepConfig,
          project,
          caType,
          raPrivateKeyDer,
          raCertDer,
          parsed,
          clientIp,
          applicationId
        });

      case ScepMessageType.RenewalReq:
        // eslint-disable-next-line @typescript-eslint/no-use-before-define
        return handleRenewal({
          profile,
          scepConfig,
          project,
          caType,
          raPrivateKeyDer,
          raCertDer,
          parsed,
          clientIp,
          applicationId
        });

      case ScepMessageType.GetCertInitial:
        // eslint-disable-next-line @typescript-eslint/no-use-before-define
        return handleGetCertInitial({
          profile,
          scepConfig,
          raPrivateKeyDer,
          raCertDer,
          parsed
        });

      default:
        throw new BadRequestError({ message: `Unsupported SCEP message type: ${parsed.messageType}` });
    }
  };

  const handleEnrollment = async ({
    profile,
    scepConfig,
    project,
    caType,
    raPrivateKeyDer,
    raCertDer,
    parsed,
    clientIp,
    applicationId
  }: {
    profile: TScepContext["profile"];
    scepConfig: TScepContext["scepConfig"];
    project: TScepContext["project"];
    caType: CaType;
    raPrivateKeyDer: Buffer;
    raCertDer: Buffer;
    parsed: TParsedScepMessage;
    clientIp: string;
    applicationId?: string;
  }): Promise<Buffer> => {
    if (!parsed.csr) {
      throw new BadRequestError({ message: "No CSR found in SCEP enrollment request" });
    }

    const csrObj = new x509.Pkcs10CertificateRequest(asNonSharedBuffer(parsed.csr));
    const challengePassword = extractScepChallengePassword(csrObj);

    const logEnrollmentEvent = (outcome: {
      status: ScepEnrollmentStatus;
      failReason?: string;
      issuedCertificateId?: string;
      issuedSerialNumber?: string;
    }) =>
      auditLogService.createAuditLog({
        projectId: profile.projectId,
        actor: { type: ActorType.SCEP_ACCOUNT, metadata: { profileId: profile.id } },
        event: {
          type: EventType.SCEP_ENROLLMENT,
          metadata: {
            profileId: profile.id,
            profileSlug: profile.slug,
            transactionId: parsed.transactionId,
            csrSubject: csrObj.subject,
            challengeType: scepConfig.challengeType as ScepChallengeType,
            clientIp,
            ...outcome
          }
        }
      });

    const validationHandler = $getValidationHandler(scepConfig.challengeType);

    const csrDer = Buffer.from(parsed.csr);
    const validationResult = await validationHandler.validateRequest({
      challengePassword,
      transactionId: parsed.transactionId,
      csrDer,
      scepConfigId: scepConfig.id,
      validationConnectionId: scepConfig.validationConnectionId
    });
    const isValid = validationResult.allowed;
    const denyReason = validationResult.allowed ? undefined : validationResult.error?.slice(0, 500);

    if (!isValid) {
      // Many SCEP clients (including sscep) send PKCSReq for both initial enrollment
      // and renewal — they don't use RenewalReq (messageType=17). Detect renewal by
      // checking if the signer cert chains to the profile CA.
      // Cert-based renewal requires the CA chain for verification, so it's only
      // supported for internal CAs (not external CAs).
      if (scepConfig.allowCertBasedRenewal && caType === CaType.INTERNAL) {
        const isRenewalViaPKCSReq = await isSignerCertIssuedByCa({
          signerCertDer: parsed.signerCertDer,
          caId: profile.caId!,
          certificateDAL,
          certificateAuthorityCertDAL,
          certificateAuthorityDAL,
          kmsDataKeyService,
          kmsKeyService
        });
        if (isRenewalViaPKCSReq) {
          // eslint-disable-next-line @typescript-eslint/no-use-before-define
          return handleRenewal({
            profile,
            scepConfig,
            project,
            caType,
            raPrivateKeyDer,
            raCertDer,
            parsed,
            clientIp,
            applicationId
          });
        }
      }

      void logEnrollmentEvent({
        status: ScepEnrollmentStatus.Failure,
        failReason: denyReason || "Invalid challenge password"
      });

      return buildCertRepFailure({
        raCertDer,
        raPrivateKeyDer,
        transactionId: parsed.transactionId,
        recipientNonce: parsed.senderNonce,
        failInfo: ScepFailInfo.BadRequest
      });
    }

    const csrPem = derToPem(csrDer, "CERTIFICATE REQUEST");

    let result: TIssuanceResult;
    try {
      // eslint-disable-next-line @typescript-eslint/no-use-before-define
      result = await issueOrQueueCertificate({
        profile,
        project,
        caType,
        parsed,
        csrPem,
        applicationId,
        isRenewal: false,
        clientIp
      });
    } catch (err) {
      // Notify the validator that post-validation issuance failed.
      await validationHandler
        .reportFailure?.({
          transactionId: parsed.transactionId,
          csrDer,
          error: err instanceof Error ? err.message : "Certificate issuance failed",
          validationConnectionId: scepConfig.validationConnectionId
        })
        .catch((reportErr) =>
          logger.error(reportErr, `Failed to report SCEP issuance failure [transactionId=${parsed.transactionId}]`)
        );
      throw err;
    }

    if (result.status === ScepIssuanceStatus.Pending) {
      if (!validationHandler.supportsPendingIssuance) {
        const failReason =
          "Certificate issuance requires approval, which the configured SCEP validation provider does not support.";
        void logEnrollmentEvent({ status: ScepEnrollmentStatus.Failure, failReason });

        await validationHandler
          .reportFailure?.({
            transactionId: parsed.transactionId,
            csrDer,
            error: failReason,
            validationConnectionId: scepConfig.validationConnectionId
          })
          .catch((reportErr) =>
            logger.error(reportErr, `Failed to report SCEP pending as failure [transactionId=${parsed.transactionId}]`)
          );

        return buildCertRepFailure({
          raCertDer,
          raPrivateKeyDer,
          transactionId: parsed.transactionId,
          recipientNonce: parsed.senderNonce,
          failInfo: ScepFailInfo.BadRequest
        });
      }

      void logEnrollmentEvent({ status: ScepEnrollmentStatus.Pending });

      return buildCertRepPending({
        raCertDer,
        raPrivateKeyDer,
        transactionId: parsed.transactionId,
        recipientNonce: parsed.senderNonce
      });
    }

    const { canDeliver } = await $reportIssuedCertificate({
      validationHandler,
      transactionId: parsed.transactionId,
      csrDer,
      certificateDer: result.issuedCertDer,
      validationConnectionId: scepConfig.validationConnectionId
    });
    if (!canDeliver) {
      void logEnrollmentEvent({
        status: ScepEnrollmentStatus.Failure,
        failReason: SCEP_ISSUANCE_NOTIFICATION_FAILED
      });

      return buildCertRepFailure({
        raCertDer,
        raPrivateKeyDer,
        transactionId: parsed.transactionId,
        recipientNonce: parsed.senderNonce,
        failInfo: ScepFailInfo.BadRequest
      });
    }

    void logEnrollmentEvent({
      status: ScepEnrollmentStatus.Success,
      issuedCertificateId: result.certificateId,
      issuedSerialNumber: result.serialNumber
    });

    return buildCertRepSuccess({
      issuedCertDer: result.issuedCertDer,
      recipientCertDer: parsed.signerCertDer,
      raCertDer,
      raPrivateKeyDer,
      transactionId: parsed.transactionId,
      recipientNonce: parsed.senderNonce,
      clientCipherOid: parsed.clientCipherOid
    });
  };

  const handleRenewal = async ({
    profile,
    scepConfig,
    project,
    caType,
    raPrivateKeyDer,
    raCertDer,
    parsed,
    clientIp,
    applicationId
  }: {
    profile: TScepContext["profile"];
    scepConfig: TScepContext["scepConfig"];
    project: TScepContext["project"];
    caType: CaType;
    raPrivateKeyDer: Buffer;
    raCertDer: Buffer;
    parsed: TParsedScepMessage;
    clientIp: string;
    applicationId?: string;
  }): Promise<Buffer> => {
    if (!scepConfig.allowCertBasedRenewal) {
      return buildCertRepFailure({
        raCertDer,
        raPrivateKeyDer,
        transactionId: parsed.transactionId,
        recipientNonce: parsed.senderNonce,
        failInfo: ScepFailInfo.BadRequest
      });
    }

    if (!parsed.csr) {
      throw new BadRequestError({ message: "No CSR found in SCEP renewal request" });
    }

    const csrObj = new x509.Pkcs10CertificateRequest(asNonSharedBuffer(parsed.csr));

    let signerCertObj: x509.X509Certificate | null = null;
    try {
      signerCertObj = new x509.X509Certificate(asNonSharedBuffer(parsed.signerCertDer));
    } catch {
      signerCertObj = null;
    }

    const isValidSigner =
      signerCertObj !== null &&
      (await isSignerCertIssuedByCa({
        signerCertDer: parsed.signerCertDer,
        signerCert: signerCertObj,
        caId: profile.caId!,
        certificateDAL,
        certificateAuthorityCertDAL,
        certificateAuthorityDAL,
        kmsDataKeyService,
        kmsKeyService
      }));

    const storedSignerCert =
      isValidSigner && signerCertObj
        ? await certificateDAL.findOneLiveFirst(
            { serialNumber: signerCertObj.serialNumber, caId: profile.caId! },
            certificateDAL.primaryNode()
          )
        : null;

    const certRequests =
      storedSignerCert && (!storedSignerCert.applicationId || caType !== CaType.INTERNAL)
        ? await certificateRequestDAL.find({ certificateId: storedSignerCert.id })
        : [];
    const signerCertApplicationId = storedSignerCert?.applicationId ?? certRequests[0]?.applicationId ?? null;

    let priorCsrSanExt: x509.Extension | null = null;
    if (signerCertObj) {
      const signerPublicKey = Buffer.from(signerCertObj.publicKey.rawData);
      for (const certRequest of certRequests) {
        if (!certRequest.csr) continue;
        try {
          const priorCsr = new x509.Pkcs10CertificateRequest(certRequest.csr);
          if (Buffer.from(priorCsr.publicKey.rawData).equals(signerPublicKey)) {
            priorCsrSanExt = priorCsr.getExtension("2.5.29.17");
            break;
          }
        } catch {
          continue;
        }
      }
    }

    const csrSanExt = csrObj.getExtension("2.5.29.17");
    const csrPem = derToPem(Buffer.from(parsed.csr), "CERTIFICATE REQUEST");
    const signerSanExt = signerCertObj ? signerCertObj.getExtension("2.5.29.17") : null;

    const renewalAuth: TScepRenewalAuthResult = signerCertObj
      ? evaluateScepRenewalAuthorization({
          isValidSigner,
          storedSignerCert: storedSignerCert && { ...storedSignerCert, applicationId: signerCertApplicationId },
          profileId: profile.id,
          applicationId,
          csrForwardedToCa: caType !== CaType.INTERNAL,
          priorCsrSubjectAltNames: priorCsrSanExt,
          csrSubjectName: csrObj.subjectName,
          signerCertSubjectName: signerCertObj.subjectName,
          csrSubjectAltNames: csrSanExt,
          csrCommonNameCopySubjectAltNames: getCommonNameCopySubjectAltNames({
            issuedSubjectAltNames: signerSanExt,
            enrollmentType: EnrollmentType.SCEP,
            csr: csrPem,
            isCsrSignedAsSent: caSignsCsrAsSent(caType)
          }),
          signerCertSubjectAltNames: signerSanExt
        })
      : { authorized: false, reason: ScepRenewalDenyReason.InvalidSigner };

    const auditMetadata = {
      profileId: profile.id,
      profileSlug: profile.slug,
      transactionId: parsed.transactionId,
      csrSubject: csrObj.subject,
      existingCertificateSerial: signerCertObj?.serialNumber,
      existingCertificateSubject: signerCertObj?.subject,
      clientIp
    };

    if (!renewalAuth.authorized) {
      const failReasonByDenyReason: Record<ScepRenewalDenyReason, string> = {
        [ScepRenewalDenyReason.InvalidSigner]:
          "Signer certificate is missing, malformed, expired, revoked, or does not chain to profile CA",
        [ScepRenewalDenyReason.SignerDeleted]:
          "Signer certificate was deleted and can no longer be renewed. Enroll a new certificate instead",
        [ScepRenewalDenyReason.WrongProfile]: "Signer certificate does not belong to this profile",
        [ScepRenewalDenyReason.WrongApplication]:
          "Signer certificate was not issued through the application handling this request",
        [ScepRenewalDenyReason.SubjectMismatch]:
          "Renewal CSR subject does not match the subject of the renewing certificate",
        [ScepRenewalDenyReason.SubjectAltNameMismatch]:
          "Renewal CSR subject alternative names do not match those of the renewing certificate"
      };
      const identityDenyReasons: ScepRenewalDenyReason[] = [
        ScepRenewalDenyReason.SubjectMismatch,
        ScepRenewalDenyReason.SubjectAltNameMismatch
      ];
      const failInfo = identityDenyReasons.includes(renewalAuth.reason)
        ? ScepFailInfo.BadRequest
        : ScepFailInfo.BadCertId;

      void auditLogService.createAuditLog({
        projectId: profile.projectId,
        actor: {
          type: ActorType.SCEP_ACCOUNT,
          metadata: { profileId: profile.id }
        },
        event: {
          type: EventType.SCEP_RENEWAL,
          metadata: {
            ...auditMetadata,
            status: ScepEnrollmentStatus.Failure,
            failReason: failReasonByDenyReason[renewalAuth.reason]
          }
        }
      });

      return buildCertRepFailure({
        raCertDer,
        raPrivateKeyDer,
        transactionId: parsed.transactionId,
        recipientNonce: parsed.senderNonce,
        failInfo
      });
    }

    const result =
      // eslint-disable-next-line @typescript-eslint/no-use-before-define
      (await $findCertificateRenewedForSameKey({
        projectId: profile.projectId,
        renewedByCertificateId: storedSignerCert?.renewedByCertificateId,
        csrPem
      })) ??
      // eslint-disable-next-line @typescript-eslint/no-use-before-define
      (await issueOrQueueCertificate({
        profile,
        project,
        caType,
        parsed,
        csrPem,
        applicationId,
        isRenewal: true,
        originalCertificateId: storedSignerCert?.id,
        renewalCommonNameSanTypes: renewalAuth.isCsrSanMatch ? [] : getSubjectAltNameTypes(signerSanExt),
        clientIp
      }));

    if (result.status === ScepIssuanceStatus.Pending) {
      void auditLogService.createAuditLog({
        projectId: profile.projectId,
        actor: { type: ActorType.SCEP_ACCOUNT, metadata: { profileId: profile.id } },
        event: {
          type: EventType.SCEP_RENEWAL,
          metadata: { ...auditMetadata, status: ScepEnrollmentStatus.Pending }
        }
      });

      return buildCertRepPending({
        raCertDer,
        raPrivateKeyDer,
        transactionId: parsed.transactionId,
        recipientNonce: parsed.senderNonce
      });
    }

    const { canDeliver } = await $reportIssuedCertificate({
      validationHandler: $getValidationHandler(scepConfig.challengeType),
      transactionId: parsed.transactionId,
      csrDer: Buffer.from(parsed.csr),
      certificateDer: result.issuedCertDer,
      validationConnectionId: scepConfig.validationConnectionId
    });
    if (!canDeliver) {
      void auditLogService.createAuditLog({
        projectId: profile.projectId,
        actor: { type: ActorType.SCEP_ACCOUNT, metadata: { profileId: profile.id } },
        event: {
          type: EventType.SCEP_RENEWAL,
          metadata: {
            ...auditMetadata,
            status: ScepEnrollmentStatus.Failure,
            failReason: SCEP_ISSUANCE_NOTIFICATION_FAILED
          }
        }
      });

      return buildCertRepFailure({
        raCertDer,
        raPrivateKeyDer,
        transactionId: parsed.transactionId,
        recipientNonce: parsed.senderNonce,
        failInfo: ScepFailInfo.BadRequest
      });
    }

    void auditLogService.createAuditLog({
      projectId: profile.projectId,
      actor: { type: ActorType.SCEP_ACCOUNT, metadata: { profileId: profile.id } },
      event: {
        type: EventType.SCEP_RENEWAL,
        metadata: {
          ...auditMetadata,
          status: ScepEnrollmentStatus.Success,
          issuedCertificateId: result.certificateId,
          issuedSerialNumber: result.serialNumber
        }
      }
    });

    return buildCertRepSuccess({
      issuedCertDer: result.issuedCertDer,
      recipientCertDer: parsed.signerCertDer,
      raCertDer,
      raPrivateKeyDer,
      transactionId: parsed.transactionId,
      recipientNonce: parsed.senderNonce,
      clientCipherOid: parsed.clientCipherOid
    });
  };

  type TIssuanceResult =
    | { status: ScepIssuanceStatus.Pending }
    | {
        status: ScepIssuanceStatus.Success;
        issuedCertDer: Buffer;
        certificateId?: string;
        serialNumber?: string;
      };

  const $recordScepTransaction = async (
    profileId: string,
    parsed: TParsedScepMessage,
    certificateRequestId: string,
    applicationId?: string,
    { awaitingApproval = false }: { awaitingApproval?: boolean } = {}
  ) => {
    const expiresAt = new Date();
    expiresAt.setHours(
      expiresAt.getHours() + (awaitingApproval ? SCEP_APPROVAL_TRANSACTION_EXPIRY_HOURS : SCEP_TRANSACTION_EXPIRY_HOURS)
    );

    await scepTransactionDAL.createIfAbsent({
      profileId,
      transactionId: parsed.transactionId,
      senderNonce: parsed.senderNonce,
      signerCertDer: parsed.signerCertDer,
      certificateRequestId,
      clientCipherOid: parsed.clientCipherOid || null,
      expiresAt,
      applicationId: applicationId ?? null
    });
  };

  // For internal CAs signs directly via signCertificateFromProfile.
  // For external CAs, creates a cert request and queues async issuance.
  const $issueOrQueueCertificate = async ({
    profile,
    project,
    caType,
    parsed,
    csrPem,
    ttl,
    applicationId,
    isRenewal,
    originalCertificateId,
    renewalCommonNameSanTypes
  }: {
    profile: TScepContext["profile"];
    project: TScepContext["project"];
    caType: CaType;
    parsed: TParsedScepMessage;
    csrPem: string;
    ttl: string;
    applicationId?: string;
    isRenewal: boolean;
    originalCertificateId?: string;
    renewalCommonNameSanTypes?: CertSubjectAlternativeNameType[];
  }): Promise<TIssuanceResult> => {
    // Internal CAs use direct signing
    if (caType === CaType.INTERNAL) {
      const result = await certificateV3Service.signCertificateFromProfile({
        enrollment: { type: ActorType.SCEP_ACCOUNT, id: profile.id, orgId: project.orgId },
        profileId: profile.id,
        csr: csrPem,
        validity: { ttl },
        enrollmentType: EnrollmentType.SCEP,
        applicationId,
        ...(isRenewal && { issuanceOperation: CertificateIssuanceOperation.RENEW, originalCertificateId }),
        renewalCommonNameSanTypes
      });

      if (result.status === CertificateRequestStatus.PENDING_APPROVAL) {
        await $recordScepTransaction(profile.id, parsed, result.certificateRequestId, applicationId, {
          awaitingApproval: true
        });
        return { status: ScepIssuanceStatus.Pending };
      }

      if (!result.certificate) {
        throw new BadRequestError({ message: "Certificate issuance failed" });
      }

      return {
        status: ScepIssuanceStatus.Success,
        issuedCertDer: Buffer.from(new x509.X509Certificate(result.certificate).rawData),
        certificateId: result.certificateId,
        serialNumber: result.serialNumber
      };
    }

    // External CA: validate policy, create cert request, queue async issuance
    if (!profile.certificatePolicyId) {
      throw new BadRequestError({ message: "Certificate policy is required for external CA issuance" });
    }

    await assertCsrKeyIssuable({ caKeyAlgorithm: undefined, csr: parseCsr(csrPem), hideCaName: true });

    const certRequest = extractCertificateRequestFromCSR(csrPem);
    const { keyAlgorithm, signatureAlgorithm } = extractAlgorithmsFromCSR(csrPem);
    // Read before converting domain components, as the order path does.
    const encodedNames = extractCsrEncodedNames(csrPem);
    const certRequestWithDefaults = withAsciiDomainComponents(
      applyProfileDefaults(
        {
          ...certRequest,
          keyAlgorithm,
          signatureAlgorithm,
          validity: { ttl }
        },
        profile.defaults
      )
    );

    const approvalPolicy = await matchCertificateRequestApprovalPolicy(
      { approvalPolicyService, approvalPolicyDAL },
      {
        projectId: profile.projectId,
        profileName: profile.slug,
        applicationId,
        actor: ActorType.SCEP_ACCOUNT,
        operation: isRenewal ? CertRequestPolicyOperation.Renewal : CertRequestPolicyOperation.Issuance
      }
    );

    const { subjectAlternativeNames } = applyCommonNameDefaultSan({
      defaults: renewalCommonNameSanTypes ? toCommonNameDefaults(renewalCommonNameSanTypes) : profile.defaults,
      enrollmentType: EnrollmentType.SCEP,
      commonName: approvalPolicy ? certRequestWithDefaults.commonName : certRequest.commonName,
      subjectAlternativeNames: certRequest.subjectAlternativeNames,
      isCsrSignedAsSent: caSignsCsrAsSent(caType)
    });
    certRequest.subjectAlternativeNames = subjectAlternativeNames;
    certRequestWithDefaults.subjectAlternativeNames = subjectAlternativeNames;

    const validationResult = await certificatePolicyService.validateCertificateRequest(
      profile.certificatePolicyId,
      certRequestWithDefaults,
      { profileCustomExtensions: profile.defaults?.customExtensions, encodedNames }
    );
    if (!validationResult.isValid) {
      throw new BadRequestError({
        message: describePolicyViolations(validationResult.errors)
      });
    }
    assertCaSupportsCustomExtensions(caType, validationResult.resolvedCustomExtensions?.length ?? 0);

    await validateCertificateRequestLicense({
      request: { ...certRequest, keyAlgorithm, signatureAlgorithm },
      altNames: (certRequest.subjectAlternativeNames ?? []).map((san) => san.value).join(","),
      projectId: profile.projectId,
      projectDAL,
      licenseService,
      quotaDeps: { projectDAL, licenseService, certManagerService, keyStore },
      applicationId,
      profileId: profile.id,
      certificateDAL:
        isRenewal && (await replacesLiveCertificate(certificateDAL, originalCertificateId)) ? undefined : certificateDAL
    });

    const createScepCertificateRequest = (
      status: CertificateRequestStatus,
      recordedRequest: typeof certRequest,
      tx?: Knex
    ) =>
      certificateRequestService.createCertificateRequest({
        enrollment: { type: ActorType.SCEP_ACCOUNT, id: profile.id, orgId: project.orgId },
        projectId: profile.projectId,
        caId: profile.caId!,
        profileId: profile.id,
        applicationId,
        commonName: recordedRequest.commonName ?? "",
        keyUsages: recordedRequest.keyUsages?.map((u) => u.toString()) ?? [],
        extendedKeyUsages: recordedRequest.extendedKeyUsages?.map((u) => u.toString()) ?? [],
        keyAlgorithm: keyAlgorithm || "",
        signatureAlgorithm: signatureAlgorithm || "",
        altNames: recordedRequest.subjectAlternativeNames,
        csr: csrPem,
        ttl,
        status,
        customExtensions: validationResult.resolvedCustomExtensions,
        enrollmentType: EnrollmentType.SCEP,
        organization: recordedRequest.organization,
        organizationalUnit: recordedRequest.organizationalUnit,
        country: recordedRequest.country,
        state: recordedRequest.state,
        locality: recordedRequest.locality,
        domainComponents: recordedRequest.domainComponents,
        ...(recordedRequest.basicConstraints && { basicConstraints: recordedRequest.basicConstraints }),
        tx
      });

    const resourceLimits = await getResourceLimits(licenseService, project.orgId);

    if (approvalPolicy) {
      const { certificateRequestId, notifyApprovers } = await certificateRequestDAL.transaction(async (tx) => {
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
            organizationId: project.orgId,
            createCertificateRequest: () =>
              createScepCertificateRequest(CertificateRequestStatus.PENDING_APPROVAL, certRequestWithDefaults, tx),
            requestData: {
              profileId: profile.id,
              profileName: profile.slug,
              certificateRequest: {
                commonName: certRequestWithDefaults.commonName,
                organization: certRequestWithDefaults.organization,
                organizationalUnit: certRequestWithDefaults.organizationalUnit,
                country: certRequestWithDefaults.country,
                state: certRequestWithDefaults.state,
                locality: certRequestWithDefaults.locality,
                domainComponents: certRequestWithDefaults.domainComponents,
                keyUsages: certRequestWithDefaults.keyUsages,
                extendedKeyUsages: certRequestWithDefaults.extendedKeyUsages,
                altNames: certRequestWithDefaults.subjectAlternativeNames,
                validity: { ttl },
                signatureAlgorithm,
                keyAlgorithm,
                customExtensions: validationResult.resolvedCustomExtensions,
                basicConstraints: certRequestWithDefaults.basicConstraints
              },
              ...(isRenewal &&
                originalCertificateId && {
                  renewalOfCertificateId: originalCertificateId,
                  ...(renewedCertificateName && { renewalOfCertificateName: renewedCertificateName })
                })
            },
            justification: `SCEP certificate request for ${certRequestWithDefaults.commonName || profile.slug}`,
            requester: { actor: ActorType.SCEP_ACCOUNT, actorId: profile.id, name: "SCEP Client", email: "" },
            resourceLimits,
            tx
          }
        );
      });

      await notifyApprovers();
      await $recordScepTransaction(profile.id, parsed, certificateRequestId, applicationId, { awaitingApproval: true });

      return { status: ScepIssuanceStatus.Pending };
    }

    await assertPendingCertificateRequestsLimit({ resourceLimits, certificateRequestDAL, orgId: project.orgId });
    const newCertRequest = await createScepCertificateRequest(CertificateRequestStatus.PENDING, certRequest);

    await certificateIssuanceQueue.queueCertificateIssuance({
      certificateId: newCertRequest.id,
      profileId: profile.id,
      caId: profile.caId!,
      customExtensions: validationResult.resolvedCustomExtensions,
      ttl,
      signatureAlgorithm: signatureAlgorithm || "",
      keyAlgorithm: keyAlgorithm || "",
      commonName: certRequest.commonName || "",
      altNames: certRequest.subjectAlternativeNames?.map((san) => ({ type: san.type, value: san.value })) || [],
      keyUsages: certRequest.keyUsages?.map((u) => u.toString()) ?? [],
      extendedKeyUsages: certRequest.extendedKeyUsages?.map((u) => u.toString()) ?? [],
      certificateRequestId: newCertRequest.id,
      csr: csrPem,
      organization: certRequest.organization,
      organizationalUnit: certRequest.organizationalUnit,
      country: certRequest.country,
      state: certRequest.state,
      locality: certRequest.locality,
      ...(applicationId && { applicationId }),
      ...(isRenewal && originalCertificateId && { isRenewal: true, originalCertificateId })
    });

    await $recordScepTransaction(profile.id, parsed, newCertRequest.id, applicationId);

    return { status: ScepIssuanceStatus.Pending };
  };

  // A device that sends a renewal again after it was issued, because the reply never reached it, is asking for a
  // certificate it was already renewed to, so it gets that one instead of a second request and a second certificate.
  // A device can renew from one certificate more than once, and each renewal links to the end of the chain, so the
  // whole chain is searched and the latest match wins. Read from the primary, since the device can send again before
  // a replica shows the new certificate.
  const $findCertificateRenewedForSameKey = async ({
    projectId,
    renewedByCertificateId,
    csrPem
  }: {
    projectId: string;
    renewedByCertificateId?: string | null;
    csrPem: string;
  }): Promise<TIssuanceResult | null> => {
    if (!renewedByCertificateId) return null;

    const primary = certificateDAL.primaryNode();
    const requestedPublicKey = Buffer.from(new x509.Pkcs10CertificateRequest(csrPem).publicKey.rawData);
    const certificateManagerKmsId = await kmsDataKeyService.getProjectCertificateKmsKeyId(projectId);
    const kmsDecryptor = await kmsKeyService.decryptWithKmsKey({ kmsId: certificateManagerKmsId });

    let match: TIssuanceResult | null = null;
    const visited = new Set<string>();
    let nextCertificateId: string | null | undefined = renewedByCertificateId;
    while (nextCertificateId && !visited.has(nextCertificateId)) {
      visited.add(nextCertificateId);
      // eslint-disable-next-line no-await-in-loop
      const renewedCertificate = await certificateDAL.findOne({ id: nextCertificateId, projectId }, primary);
      if (!renewedCertificate) break;
      nextCertificateId = renewedCertificate.renewedByCertificateId;

      if (
        renewedCertificate.deletedAt ||
        renewedCertificate.status === CertStatus.REVOKED ||
        new Date() > new Date(renewedCertificate.notAfter)
      ) {
        continue;
      }

      // eslint-disable-next-line no-await-in-loop
      const certBody = await certificateBodyDAL.findOne({ certId: renewedCertificate.id }, primary);
      if (!certBody?.encryptedCertificate) continue;

      const renewedCertObj = new x509.X509Certificate(
        // eslint-disable-next-line no-await-in-loop
        await kmsDecryptor({ cipherTextBlob: certBody.encryptedCertificate })
      );
      if (Buffer.from(renewedCertObj.publicKey.rawData).equals(requestedPublicKey)) {
        match = {
          status: ScepIssuanceStatus.Success,
          issuedCertDer: Buffer.from(renewedCertObj.rawData),
          certificateId: renewedCertificate.id,
          serialNumber: renewedCertificate.serialNumber
        };
      }
    }
    return match;
  };

  // A device that sends a renewal again while it waits for approval is still asking for the same certificate. It's
  // read from the primary, since the device can send again before a replica shows the held request.
  const $findHeldRenewalOfSameKey = async ({
    projectId,
    originalCertificateId,
    csrPem
  }: {
    projectId: string;
    originalCertificateId: string;
    csrPem: string;
  }) => {
    const primary = certificateDAL.primaryNode();
    const heldRequestIds = await certificateDAL.findCertificateRequestIdsOfRenewalsAwaitingApproval(
      { certificateId: originalCertificateId, projectId },
      primary
    );
    const publicKey = Buffer.from(new x509.Pkcs10CertificateRequest(csrPem).publicKey.rawData);

    for (const heldRequestId of heldRequestIds) {
      // eslint-disable-next-line no-await-in-loop
      const heldRequest = await certificateRequestDAL.findById(heldRequestId, primary);
      if (
        !heldRequest?.csr ||
        heldRequest.status !== CertificateRequestStatus.PENDING_APPROVAL ||
        heldRequest.enrollmentType !== EnrollmentType.SCEP
      ) {
        continue;
      }
      try {
        const heldPublicKey = Buffer.from(new x509.Pkcs10CertificateRequest(heldRequest.csr).publicKey.rawData);
        if (heldPublicKey.equals(publicKey)) return heldRequest.id;
      } catch {
        continue;
      }
    }
    return null;
  };

  const issueOrQueueCertificate = async ({
    isRenewal,
    clientIp,
    ...params
  }: Omit<Parameters<typeof $issueOrQueueCertificate>[0], "ttl"> & { clientIp: string }): Promise<TIssuanceResult> => {
    try {
      const { ttl } = await resolveIssuanceParams(params.profile);
      return await $issueOrQueueCertificate({ ...params, isRenewal, ttl });
    } catch (error) {
      if (error instanceof RenewalAwaitingApprovalError && params.originalCertificateId) {
        const heldRequestId = await $findHeldRenewalOfSameKey({
          projectId: params.profile.projectId,
          originalCertificateId: params.originalCertificateId,
          csrPem: params.csrPem
        });
        if (heldRequestId) {
          // The device may have sent this under a new transaction ID, which it then polls with.
          await $recordScepTransaction(params.profile.id, params.parsed, heldRequestId, params.applicationId, {
            awaitingApproval: true
          });
          return { status: ScepIssuanceStatus.Pending };
        }
      }

      let operation =
        params.caType === CaType.INTERNAL ? CertificateIssuanceOperation.SIGN : CertificateIssuanceOperation.ORDER;
      if (isRenewal) operation = CertificateIssuanceOperation.RENEW;

      let commonName: string | undefined;
      try {
        commonName = extractCertificateRequestFromCSR(params.csrPem).commonName || undefined;
      } catch {
        commonName = undefined;
      }

      await recordCertificateIssuanceFailure(
        { auditLogService, certificateAuthorityDAL, pkiApplicationDAL },
        {
          auditLogInfo: {
            ipAddress: clientIp,
            actor: { type: ActorType.SCEP_ACCOUNT, metadata: { profileId: params.profile.id } }
          },
          projectId: params.profile.projectId,
          error,
          metadata: {
            operation,
            enrollmentType: EnrollmentType.SCEP,
            certificateProfileId: params.profile.id,
            profileName: params.profile.slug,
            caId: params.profile.caId,
            commonName,
            applicationId: params.applicationId,
            originalCertificateId: params.originalCertificateId
          }
        }
      );
      throw error;
    }
  };

  const handleGetCertInitial = async ({
    profile,
    scepConfig,
    raPrivateKeyDer,
    raCertDer,
    parsed
  }: {
    profile: TScepContext["profile"];
    scepConfig: TScepContext["scepConfig"];
    raPrivateKeyDer: Buffer;
    raCertDer: Buffer;
    parsed: TParsedScepMessage;
  }): Promise<Buffer> => {
    const transaction = await scepTransactionDAL.findByProfileAndTransactionId(profile.id, parsed.transactionId);

    if (!transaction) {
      return buildCertRepFailure({
        raCertDer,
        raPrivateKeyDer,
        transactionId: parsed.transactionId,
        recipientNonce: parsed.senderNonce,
        failInfo: ScepFailInfo.BadCertId
      });
    }

    if (new Date() > new Date(transaction.expiresAt)) {
      return buildCertRepFailure({
        raCertDer,
        raPrivateKeyDer,
        transactionId: parsed.transactionId,
        recipientNonce: parsed.senderNonce,
        failInfo: ScepFailInfo.BadTime
      });
    }

    if (!transaction.certificateRequestId) {
      return buildCertRepFailure({
        raCertDer,
        raPrivateKeyDer,
        transactionId: parsed.transactionId,
        recipientNonce: parsed.senderNonce,
        failInfo: ScepFailInfo.BadRequest
      });
    }

    const certRequest = await certificateRequestDAL.findById(transaction.certificateRequestId);
    if (!certRequest) {
      return buildCertRepFailure({
        raCertDer,
        raPrivateKeyDer,
        transactionId: parsed.transactionId,
        recipientNonce: parsed.senderNonce,
        failInfo: ScepFailInfo.BadRequest
      });
    }

    switch (certRequest.status) {
      case CertificateRequestStatus.PENDING_APPROVAL:
      case CertificateRequestStatus.PENDING:
      case CertificateRequestStatus.PENDING_VALIDATION:
        return buildCertRepPending({
          raCertDer,
          raPrivateKeyDer,
          transactionId: parsed.transactionId,
          recipientNonce: parsed.senderNonce
        });

      case CertificateRequestStatus.ISSUED: {
        if (!certRequest.certificateId) {
          return buildCertRepFailure({
            raCertDer,
            raPrivateKeyDer,
            transactionId: parsed.transactionId,
            recipientNonce: parsed.senderNonce,
            failInfo: ScepFailInfo.BadRequest
          });
        }

        const certBody = await certificateBodyDAL.findOne({ certId: certRequest.certificateId });
        if (!certBody || !certBody.encryptedCertificate) {
          return buildCertRepFailure({
            raCertDer,
            raPrivateKeyDer,
            transactionId: parsed.transactionId,
            recipientNonce: parsed.senderNonce,
            failInfo: ScepFailInfo.BadRequest
          });
        }

        const certificateManagerKmsId = await kmsDataKeyService.getProjectCertificateKmsKeyId(profile.projectId);
        const kmsDecryptor = await kmsKeyService.decryptWithKmsKey({ kmsId: certificateManagerKmsId });
        const decryptedCert = await kmsDecryptor({ cipherTextBlob: certBody.encryptedCertificate });

        const issuedCertDer = Buffer.from(new x509.X509Certificate(decryptedCert).rawData);

        const { canDeliver } = await $reportIssuedCertificate({
          validationHandler: $getValidationHandler(scepConfig.challengeType),
          transactionId: parsed.transactionId,
          csrDer: certRequest.csr ? Buffer.from(new x509.Pkcs10CertificateRequest(certRequest.csr).rawData) : null,
          certificateDer: issuedCertDer,
          validationConnectionId: scepConfig.validationConnectionId
        });
        if (!canDeliver) {
          return buildCertRepFailure({
            raCertDer,
            raPrivateKeyDer,
            transactionId: parsed.transactionId,
            recipientNonce: parsed.senderNonce,
            failInfo: ScepFailInfo.BadRequest
          });
        }

        return buildCertRepSuccess({
          issuedCertDer,
          recipientCertDer: transaction.signerCertDer,
          raCertDer,
          raPrivateKeyDer,
          transactionId: parsed.transactionId,
          recipientNonce: parsed.senderNonce,
          clientCipherOid: transaction.clientCipherOid || undefined
        });
      }

      default:
        return buildCertRepFailure({
          raCertDer,
          raPrivateKeyDer,
          transactionId: parsed.transactionId,
          recipientNonce: parsed.senderNonce,
          failInfo: ScepFailInfo.BadRequest
        });
    }
  };

  const generateDynamicChallenge = async ({ profileId, applicationId, actor }: TGenerateDynamicChallengeDTO) => {
    const profile = await certificateProfileDAL.findByIdWithConfigs(profileId);
    if (!profile) {
      throw new NotFoundError({ message: "SCEP profile not found" });
    }
    if (!applicationId && profile.enrollmentType !== EnrollmentType.SCEP) {
      throw new NotFoundError({ message: "SCEP profile not found" });
    }

    let resolvedScepConfigId: string | null = null;
    if (applicationId) {
      const junction = await pkiApplicationProfileDAL.findOneByApplicationAndProfile(applicationId, profileId);
      if (!junction) {
        throw new NotFoundError({
          message: `Profile '${profileId}' is not attached to application '${applicationId}'.`
        });
      }
      resolvedScepConfigId = junction.scepConfigId ?? null;

      const permission = await applicationPermissionService.getApplicationPermission({
        actor,
        projectId: profile.projectId,
        applicationId
      });
      permission.assert({
        action: ApplicationEnrollmentPermissionActions.GenerateScepChallenge,
        subject: ApplicationPermissionSub.ApplicationEnrollment
      });
    } else {
      resolvedScepConfigId = profile.scepConfigId ?? null;
      const permission = await projectPermissionService.getProjectPermission({
        actor,
        projectId: profile.projectId,
        type: ProjectType.CertificateManager
      });
      permission.assert({
        action: ProjectPermissionCertificateProfileActions.Edit,
        subject: ProjectPermissionSub.CertificateProfiles,
        fields: { slug: profile.slug }
      });
    }

    if (!resolvedScepConfigId) {
      throw new BadRequestError({
        message: applicationId
          ? "SCEP enrollment is not configured for this profile on the Application."
          : "SCEP enrollment not configured for this profile"
      });
    }

    const scepConfig = await scepEnrollmentConfigDAL.findById(resolvedScepConfigId);
    if (!scepConfig) {
      throw new NotFoundError({ message: "SCEP configuration not found" });
    }

    if (scepConfig.challengeType !== ScepChallengeType.DYNAMIC) {
      throw new BadRequestError({ message: "Dynamic challenges are not enabled for this SCEP profile" });
    }

    const project = await projectDAL.findOne({ id: profile.projectId });
    if (!project) {
      throw new NotFoundError({ message: "Project not found" });
    }

    const plan = await licenseService.getPlan(project.orgId);
    if (!plan.has(PlanFeature.PkiScep)) {
      throw new BadRequestError({
        message: "Failed to generate SCEP challenge due to plan restriction. Upgrade to the Enterprise plan."
      });
    }

    const challengePlaintext = randomBytes(32).toString("hex");

    const hashedChallenge = crypto.nativeCrypto.createHash("sha256").update(challengePlaintext).digest("hex");

    const expiryMinutes = scepConfig.dynamicChallengeExpiryMinutes ?? 60;
    const maxPending = scepConfig.dynamicChallengeMaxPending ?? 100;

    const expiresAt = new Date();
    expiresAt.setMinutes(expiresAt.getMinutes() + expiryMinutes);

    await scepDynamicChallengeDAL.transaction(async (tx) => {
      const pendingCount = await scepDynamicChallengeDAL.countPending(scepConfig.id, tx);
      if (pendingCount >= maxPending) {
        throw new BadRequestError({
          message: `Maximum number of pending challenges (${maxPending}) reached. Wait for existing challenges to expire or be used.`
        });
      }

      await scepDynamicChallengeDAL.create(
        {
          scepConfigId: scepConfig.id,
          hashedChallenge,
          expiresAt
        },
        tx
      );
    });

    void scepDynamicChallengeDAL.pruneExpired(scepConfig.id);

    const application = applicationId ? await pkiApplicationDAL.findById(applicationId) : null;

    return {
      challenge: challengePlaintext,
      projectId: profile.projectId,
      profileSlug: profile.slug,
      applicationName: application?.name ?? null,
      expiresAt: expiresAt.toISOString()
    };
  };

  return {
    getCaCaps,
    getCaCert,
    handlePkiOperation,
    generateDynamicChallenge
  };
};
