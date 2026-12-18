import { DelayedError, Job, UnrecoverableError } from "bullmq";

import { TCertificateRequests, TCertificates } from "@app/db/schemas";
import { TConnectionAccessService } from "@app/domains/platform/app-connections/ce/module";
import {
  TGatewayConnectionService,
  TGatewayReadService,
  TGatewayRoutingService
} from "@app/domains/platform/gateway/ce/module";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { TKmsDataKeyService, TKmsKeyService } from "@app/domains/platform/kms-core/ce/module";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
import { TKeyStoreFactory } from "@app/keystore/keystore";
import { keyAlgorithmToAlgCfg } from "@app/lib/certificates/x509-fns";
import { crypto } from "@app/lib/crypto/cryptography";
import { BadRequestError, NotFoundError } from "@app/lib/errors";
import { isBadRequestError } from "@app/lib/errors/guards";
import { logger } from "@app/lib/logger";
import { getResourceLimits } from "@app/lib/resource-limits";
import { QueueJobs, QueueName, TQueueServiceFactory } from "@app/queue";
import { TResolvedCustomExtension } from "@app/services/certificate-common/certificate-extension-fns";
import {
  assertCertificatesPerApplicationLimit,
  replacesLiveCertificate
} from "@app/services/certificate-common/certificate-quota-fns";
import { TCertificateProfileDALFactory } from "@app/services/certificate-profile/certificate-profile-dal";
import { EnrollmentType } from "@app/services/certificate-profile/certificate-profile-types";
import {
  getIssuanceAlertEvent,
  TCertificateAlertEventEmitter
} from "@app/services/certificate/certificate-alert-events";
import { TCertificateDALFactory } from "@app/services/certificate/certificate-dal";
import { assertCertificateNotDeleted } from "@app/services/certificate/certificate-fns";
import {
  CertExtendedKeyUsage,
  CertKeyUsage,
  CertSubjectAlternativeNameType,
  toAltNameMappings
} from "@app/services/certificate/certificate-types";
import { TOidcIssuerServiceFactory } from "@app/services/oidc-issuer/oidc-issuer-service";
import { TProjectDALFactory } from "@app/services/project/project-dal";
import { TTelemetryServiceFactory } from "@app/services/telemetry/telemetry-service";

import {
  CaOperationFailureStage,
  CertificateIssuanceOperation,
  CertKeyAlgorithm
} from "../certificate-common/certificate-constants";
import type { TAltNameEntry } from "../certificate-common/certificate-constants";
import {
  CaOrderOutcomeUnknownError,
  CertificateRequestCancelledError,
  EXTERNAL_CA_RECHECK_INTERVAL_MS,
  ExternalCaPendingError,
  RetryableCaError
} from "../certificate-common/certificate-request-errors";
import { reportCertificateIssued } from "../certificate-common/certificate-telemetry-fns";
import {
  DigiCertExternalMetadataSchema,
  GoDaddyExternalMetadataSchema
} from "../certificate-common/external-metadata-schemas";
import { TCertificateRequestDALFactory } from "../certificate-request/certificate-request-dal";
import { TCertificateRequestServiceFactory } from "../certificate-request/certificate-request-service";
import { CertificateRequestStatus } from "../certificate-request/certificate-request-types";
import { TCertificateSyncDALFactory } from "../certificate-sync/certificate-sync-dal";
import { resolveEffectiveTtl } from "../certificate-v3/certificate-v3-fns";
import { TRenewCertificateDTO } from "../certificate-v3/certificate-v3-types";
import { TCertificateBodyDALFactory } from "../certificate/certificate-body-dal";
import { TCertificateSecretDALFactory } from "../certificate/certificate-secret-dal";
import { TApiEnrollmentConfigDALFactory } from "../enrollment-config/api-enrollment-config-dal";
import { TPkiAlertV2QueueServiceFactory } from "../pki-alert-v2/pki-alert-v2-queue";
import { PkiAlertEventType } from "../pki-alert-v2/pki-alert-v2-types";
import { TPkiApplicationProfileDALFactory } from "../pki-application/pki-application-profile-dal";
import { TPkiSubscriberDALFactory } from "../pki-subscriber/pki-subscriber-dal";
import { TPkiSyncDALFactory } from "../pki-sync/pki-sync-dal";
import { TPkiSyncQueueFactory } from "../pki-sync/pki-sync-queue";
import { TRenewedCertificateSyncDAL } from "../pki-sync/pki-sync-utils";
import { TResourceMetadataDALFactory } from "../resource-metadata/resource-metadata-dal";
import { copyMetadataFromRequestToCertificate } from "../resource-metadata/resource-metadata-fns";
import { runWithAcmeCancellation } from "./acme/acme-cancellation";
import {
  ACME_ORDER_TIMEOUT_MS,
  AcmeOrderTimeoutError,
  AcmeOrderFinalizedError,
  AcmeRateLimitError,
  AcmeTransientError,
  isAcmeRateLimitError,
  runWithAcmeOrderTimeout
} from "./acme/acme-certificate-authority-errors";
import { AcmeCertificateAuthorityFns, createAcmeOrderCsr } from "./acme/acme-certificate-authority-fns";
import { ADCSCertificateAuthorityFns } from "./adcs/adcs-certificate-authority-fns";
import { applyAsyncIssuedCertificateSettings } from "./async-issued-certificate-fns";
import { AcmPendingError, AcmTerminalError } from "./aws-acm-public-ca/aws-acm-public-ca-certificate-authority-errors";
import { AwsAcmPublicCaCertificateAuthorityFns } from "./aws-acm-public-ca/aws-acm-public-ca-certificate-authority-fns";
import { AwsPcaCertificateAuthorityFns } from "./aws-pca/aws-pca-certificate-authority-fns";
import { AwsPcaCertificateRequestMetadataSchema } from "./aws-pca/aws-pca-certificate-authority-schemas";
import { TAwsPcaCertificateOrderResume } from "./aws-pca/aws-pca-certificate-authority-types";
import { AzureAdCsCertificateAuthorityFns } from "./azure-ad-cs/azure-ad-cs-certificate-authority-fns";
import { AzureAdCsCertificateRequestMetadataSchema } from "./azure-ad-cs/azure-ad-cs-certificate-authority-schemas";
import { TAzureAdCsCertificateOrderResume } from "./azure-ad-cs/azure-ad-cs-certificate-authority-types";
import { TCertificateAuthorityDALFactory } from "./certificate-authority-dal";
import { CaStatus, CaType } from "./certificate-authority-enums";
import { awsTransientCaError, isAwsTransientError } from "./certificate-authority-errors";
import {
  assertCaSupportsCustomExtensions,
  caGeneratesCsrWithSans,
  caIssuanceRequiresQueuedTtl
} from "./certificate-authority-maps";
import {
  DigiCertCertificateAuthorityFns,
  TDigiCertBeforeOrderHook
} from "./digicert/digicert-certificate-authority-fns";
import { DigiCertDcvRecheckMetadataSchema } from "./digicert/digicert-certificate-authority-schemas";
import { TDigiCertCertificateRequestMetadata } from "./digicert/digicert-certificate-authority-types";
import {
  appendDomainValidationFailures,
  DCV_RECHECK_INTERVAL_MS,
  DCV_RECHECK_WINDOW_MS,
  digiCertDomainValidationFactory
} from "./digicert/digicert-domain-validation";
import { TExternalCertificateAuthorityDALFactory } from "./external-certificate-authority-dal";
import { GcpCasCertificateAuthorityFns } from "./gcp-cas/gcp-cas-certificate-authority-fns";
import { GcpCasCertificateRequestMetadataSchema } from "./gcp-cas/gcp-cas-certificate-authority-schemas";
import { TGcpCasCertificateOrderResume } from "./gcp-cas/gcp-cas-certificate-authority-types";
import { GoDaddyCertificateAuthorityFns } from "./godaddy/godaddy-certificate-authority-fns";
import { VenafiTppCertificateAuthorityFns } from "./venafi-tpp/venafi-tpp-certificate-authority-fns";
import { VenafiTppCertificateRequestMetadataSchema } from "./venafi-tpp/venafi-tpp-certificate-authority-schemas";
import { buildZeroSslDcvOutcome, ZeroSslCertificateAuthorityFns } from "./zerossl/zerossl-certificate-authority-fns";

const base64UrlToBase64 = (base64url: string): string => {
  let base64 = base64url.replace(/-/g, "+").replace(/_/g, "/");

  const padding = base64.length % 4;
  if (padding === 2) {
    base64 += "==";
  } else if (padding === 3) {
    base64 += "=";
  }

  return base64;
};

const ensureCsrPemFormat = (csr: string): string => {
  const trimmedCsr = csr.trim();

  if (
    trimmedCsr.includes("-----BEGIN CERTIFICATE REQUEST-----") ||
    trimmedCsr.includes("-----BEGIN NEW CERTIFICATE REQUEST-----")
  ) {
    return trimmedCsr;
  }

  const standardBase64 = base64UrlToBase64(trimmedCsr);

  const base64Lines = standardBase64.match(/.{1,64}/g) || [standardBase64];
  return `-----BEGIN CERTIFICATE REQUEST-----\n${base64Lines.join("\n")}\n-----END CERTIFICATE REQUEST-----`;
};

const extractProfileTemplate = async (
  certificateProfileDAL: Pick<TCertificateProfileDALFactory, "findById"> | undefined,
  profileId: string | undefined
): Promise<string | undefined> => {
  if (!certificateProfileDAL || !profileId) return undefined;
  try {
    const profile = await certificateProfileDAL.findById(profileId);
    if (profile?.externalConfigs && typeof profile.externalConfigs === "object" && profile.externalConfigs !== null) {
      const { template } = profile.externalConfigs;
      if (typeof template === "string") return template;
    }
  } catch (error) {
    logger.warn(
      `Failed to fetch profile ${profileId} for template extraction: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  return undefined;
};

const isCertificateRequestNoLongerPending = (status: string) =>
  status !== CertificateRequestStatus.PENDING && status !== CertificateRequestStatus.PENDING_VALIDATION;

const parseCertificateRequestMetadata = (metadata?: string | null): unknown => {
  if (!metadata) return undefined;
  try {
    return JSON.parse(metadata) as unknown;
  } catch {
    return undefined;
  }
};

export type TIssueCertificateFromProfileJobData = {
  certificateId: string;
  profileId?: string;
  caId: string;
  caType?: CaType;
  commonName?: string;
  altNames?: TAltNameEntry[];
  ttl?: string;
  signatureAlgorithm: string;
  keyAlgorithm: string;
  keyUsages?: string[];
  extendedKeyUsages?: string[];
  isRenewal?: boolean;
  externalConfiguration?: TRenewCertificateDTO["externalConfiguration"];
  originalCertificateId?: string;
  certificateRequestId?: string;
  csr?: string;
  organization?: string;
  organizationalUnit?: string;
  country?: string;
  state?: string;
  locality?: string;
  applicationId?: string;
  basicConstraints?: { isCA: boolean; pathLength?: number | null } | null;
  customExtensions?: TResolvedCustomExtension[];
  acmeWaitStartedAt?: string;
  acmOrderAccepted?: boolean;
};

type TCertificateIssuanceQueueFactoryDep = {
  certificateAuthorityDAL: TCertificateAuthorityDALFactory;
  connectionAccessService: Pick<
    TConnectionAccessService,
    "findById" | "reveal" | "saveRefreshedCredentials" | "within" | "connectForProject"
  >;
  externalCertificateAuthorityDAL: Pick<
    TExternalCertificateAuthorityDALFactory,
    "create" | "update" | "findOne" | "findExternalCaConfigurationForUpdate"
  >;
  certificateDAL: TCertificateDALFactory;
  projectDAL: Pick<TProjectDALFactory, "findProjectBySlug" | "findOne" | "findById">;
  kmsDataKeyService: TKmsDataKeyService;
  instanceConfigService: TInstanceConfigService;
  kmsKeyService: TKmsKeyService;
  certificateBodyDAL: Pick<TCertificateBodyDALFactory, "create" | "findOne">;
  certificateSecretDAL: Pick<TCertificateSecretDALFactory, "create">;
  queueService: TQueueServiceFactory;
  pkiSubscriberDAL: Pick<TPkiSubscriberDALFactory, "findById" | "updateById">;
  pkiSyncDAL: Pick<TPkiSyncDALFactory, "find" | "primaryNode">;
  pkiSyncQueue: Pick<TPkiSyncQueueFactory, "queuePkiSyncSyncCertificatesById" | "queuePkiSyncLinkMatchingCertificates">;
  certificateSyncDAL: TRenewedCertificateSyncDAL & Pick<TCertificateSyncDALFactory, "primaryNode">;
  certificateProfileDAL?: Pick<TCertificateProfileDALFactory, "findById" | "findByIdWithConfigs">;
  certificateRequestService?: Pick<
    TCertificateRequestServiceFactory,
    "attachCertificateToRequest" | "updateCertificateRequestStatus" | "recordApprovedRenewalIssued"
  >;
  certificateRequestDAL?: Pick<
    TCertificateRequestDALFactory,
    | "updateById"
    | "findById"
    | "setPendingMessage"
    | "transitionToPendingValidation"
    | "saveExternalCaResumeState"
    | "attachCertificateIfUnlinked"
    | "updateMetadataIfPending"
  >;
  resourceMetadataDAL: Pick<TResourceMetadataDALFactory, "find" | "insertMany">;
  pkiAlertV2Queue?: Pick<TPkiAlertV2QueueServiceFactory, "queueCertificateEvent">;
  certificateAlertEventEmitter: Pick<TCertificateAlertEventEmitter, "notify">;
  pkiApplicationProfileDAL?: Pick<TPkiApplicationProfileDALFactory, "findOneByApplicationAndProfile">;
  apiEnrollmentConfigDAL?: Pick<TApiEnrollmentConfigDALFactory, "findById">;
  gatewayConnectionService: Pick<
    TGatewayConnectionService,
    "getPlatformConnectionDetailsByGatewayId" | "withProxy" | "agent"
  >;
  gatewayRoutingService: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId">;
  gatewayReadService: Pick<TGatewayReadService, "getGatewayById">;
  keyStore: Pick<TKeyStoreFactory, "acquireLock">;
  telemetryService: Pick<TTelemetryServiceFactory, "sendPostHogEvents">;
  oidcIssuerService: Pick<TOidcIssuerServiceFactory, "signToken">;
  licenseService: Pick<TLicenseService, "getPlan">;
};

export type TCertificateIssuanceQueueFactory = ReturnType<typeof certificateIssuanceQueueFactory>;

export const certificateIssuanceQueueFactory = ({
  certificateAuthorityDAL,
  connectionAccessService,
  externalCertificateAuthorityDAL,
  certificateDAL,
  projectDAL,
  kmsDataKeyService,
  instanceConfigService,
  kmsKeyService,
  queueService,
  certificateBodyDAL,
  certificateSecretDAL,
  pkiSubscriberDAL,
  pkiSyncDAL,
  pkiSyncQueue,
  certificateSyncDAL,
  certificateProfileDAL,
  certificateRequestService,
  certificateRequestDAL,
  resourceMetadataDAL,
  pkiAlertV2Queue,
  certificateAlertEventEmitter,
  pkiApplicationProfileDAL,
  apiEnrollmentConfigDAL,
  gatewayConnectionService,
  gatewayRoutingService,
  gatewayReadService,
  keyStore,
  telemetryService,
  oidcIssuerService,
  licenseService
}: TCertificateIssuanceQueueFactoryDep) => {
  const acmeFns = AcmeCertificateAuthorityFns({
    connectionAccessService,
    certificateAuthorityDAL,
    externalCertificateAuthorityDAL,
    certificateDAL,
    certificateBodyDAL,
    certificateSecretDAL,
    kmsDataKeyService,
    instanceConfigService,
    kmsKeyService,
    pkiSubscriberDAL,
    pkiSyncDAL,
    pkiSyncQueue,
    certificateProfileDAL,
    gatewayConnectionService,
    gatewayRoutingService,
    keyStore,
    oidcIssuerService
  });

  const azureAdCsFns = AzureAdCsCertificateAuthorityFns({
    connectionAccessService,
    certificateAuthorityDAL,
    externalCertificateAuthorityDAL,
    certificateDAL,
    certificateBodyDAL,
    certificateSecretDAL,
    kmsDataKeyService,
    kmsKeyService,
    pkiSubscriberDAL,
    pkiSyncDAL,
    pkiSyncQueue,
    certificateProfileDAL
  });

  const adcsFns = ADCSCertificateAuthorityFns({
    connectionAccessService,
    certificateAuthorityDAL,
    externalCertificateAuthorityDAL,
    certificateDAL,
    certificateBodyDAL,
    certificateSecretDAL,
    kmsDataKeyService,
    kmsKeyService,
    certificateProfileDAL,
    gatewayConnectionService,
    gatewayRoutingService,
    gatewayReadService
  });

  const awsPcaFns = AwsPcaCertificateAuthorityFns({
    connectionAccessService,
    certificateAuthorityDAL,
    externalCertificateAuthorityDAL,
    certificateDAL,
    certificateBodyDAL,
    certificateSecretDAL,
    kmsDataKeyService,
    instanceConfigService,
    kmsKeyService,
    certificateProfileDAL
  });

  const gcpCasFns = GcpCasCertificateAuthorityFns({
    connectionAccessService,
    certificateAuthorityDAL,
    externalCertificateAuthorityDAL,
    certificateDAL,
    certificateBodyDAL,
    certificateSecretDAL,
    kmsDataKeyService,
    instanceConfigService,
    kmsKeyService,
    oidcIssuerService
  });

  const digicertFns = DigiCertCertificateAuthorityFns({
    connectionAccessService,
    certificateAuthorityDAL,
    externalCertificateAuthorityDAL,
    certificateDAL,
    certificateBodyDAL,
    certificateSecretDAL,
    certificateSyncDAL,
    pkiSyncDAL,
    resourceMetadataDAL,
    keyStore,
    kmsDataKeyService,
    kmsKeyService,
    instanceConfigService,
    oidcIssuerService,
    gatewayConnectionService,
    gatewayRoutingService
  });

  const digicertDomainValidation = digiCertDomainValidationFactory({
    connectionAccessService,
    instanceConfigService,
    oidcIssuerService,
    gatewayConnectionService,
    gatewayRoutingService,
    keyStore
  });

  const godaddyFns = GoDaddyCertificateAuthorityFns({
    connectionAccessService,
    certificateAuthorityDAL,
    externalCertificateAuthorityDAL,
    certificateDAL,
    certificateBodyDAL,
    certificateSecretDAL,
    kmsDataKeyService,
    kmsKeyService
  });

  const zerosslFns = ZeroSslCertificateAuthorityFns({
    connectionAccessService,
    certificateAuthorityDAL,
    externalCertificateAuthorityDAL,
    certificateDAL,
    certificateBodyDAL,
    certificateSecretDAL,
    kmsDataKeyService,
    kmsKeyService,
    instanceConfigService,
    oidcIssuerService,
    gatewayConnectionService,
    gatewayRoutingService,
    keyStore,
    queueService
  });

  const awsAcmPublicCaFns = AwsAcmPublicCaCertificateAuthorityFns({
    connectionAccessService,
    certificateAuthorityDAL,
    externalCertificateAuthorityDAL,
    certificateDAL,
    certificateBodyDAL,
    certificateSecretDAL,
    kmsDataKeyService,
    instanceConfigService,
    kmsKeyService,
    certificateProfileDAL
  });

  const venafiTppFns = VenafiTppCertificateAuthorityFns({
    connectionAccessService,
    certificateAuthorityDAL,
    externalCertificateAuthorityDAL,
    certificateDAL,
    certificateBodyDAL,
    certificateSecretDAL,
    kmsDataKeyService,
    kmsKeyService,
    certificateProfileDAL,
    gatewayConnectionService,
    gatewayRoutingService
  });

  const encryptPrivateKey = async (projectId: string, privateKey: string) => {
    const certificateManagerKmsId = await kmsDataKeyService.getProjectCertificateKmsKeyId(projectId);
    const kmsEncryptor = await kmsKeyService.encryptWithKmsKey({ kmsId: certificateManagerKmsId });
    const { cipherTextBlob } = await kmsEncryptor({ plainText: Buffer.from(privateKey) });
    return cipherTextBlob;
  };

  const decryptPrivateKey = async (projectId: string, encryptedPrivateKey: Buffer) => {
    const certificateManagerKmsId = await kmsDataKeyService.getProjectCertificateKmsKeyId(projectId);
    const kmsDecryptor = await kmsKeyService.decryptWithKmsKey({ kmsId: certificateManagerKmsId });
    return (await kmsDecryptor({ cipherTextBlob: encryptedPrivateKey })).toString("utf8");
  };

  /**
   * Queue a certificate issuance job.
   */
  const queueCertificateIssuance = async (jobData: TIssueCertificateFromProfileJobData) => {
    const { caType, certificateId, certificateRequestId } = jobData;

    // ACM DNS validation can take 5–30 minutes; the function is fully idempotent via
    // IdempotencyToken, so we poll longer with a fixed backoff instead of exponential.
    const queueOpts =
      caType === CaType.AWS_ACM_PUBLIC_CA
        ? { attempts: 30, backoff: { type: "fixed" as const, delay: 60000 } }
        : { attempts: 3, backoff: { type: "exponential" as const, delay: 5000 } };

    const jobIdSeed = certificateRequestId ?? certificateId;

    if (certificateRequestId && certificateRequestDAL) {
      try {
        await certificateRequestDAL.setPendingMessage(certificateRequestId, "Waiting in the issuance queue");
      } catch (error) {
        logger.warn(error, `Failed to set queued pendingMessage [certificateRequestId=${certificateRequestId}]`);
      }
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-argument
    await queueService.queue(QueueName.CertificateIssuance, QueueJobs.CaIssueCertificateFromProfile, jobData as any, {
      jobId: `certificate-issuance-${jobIdSeed}`,
      ...queueOpts
    });
  };

  /**
   * Process certificate issuance jobs
   */
  const processCertificateIssuanceJobs = async (
    data: TIssueCertificateFromProfileJobData,
    signal?: AbortSignal,
    attemptsMade = 0,
    job?: Pick<Job, "moveToDelayed" | "updateData" | "opts">,
    token?: string
  ) => {
    const {
      certificateId,
      profileId,
      caId,
      commonName,
      altNames,
      ttl,
      signatureAlgorithm,
      keyAlgorithm,
      keyUsages,
      extendedKeyUsages,
      isRenewal,
      externalConfiguration,
      originalCertificateId,
      certificateRequestId,
      csr,
      organization,
      organizationalUnit,
      country,
      state,
      locality,
      basicConstraints,
      customExtensions
    } = data;
    const altNameEntries = altNames ?? [];
    const issuanceOperation = isRenewal ? CertificateIssuanceOperation.RENEW : CertificateIssuanceOperation.ORDER;

    const setPending = async (message: string) => {
      if (!certificateRequestId || !certificateRequestDAL) return;
      try {
        await certificateRequestDAL.setPendingMessage(certificateRequestId, message);
      } catch (error) {
        logger.warn(error, `Failed to set pendingMessage [certificateRequestId=${certificateRequestId}]`);
      }
    };

    const isCancelled = async (): Promise<boolean> => {
      if (!certificateRequestId || !certificateRequestDAL) return false;
      // Approval sets the request PENDING just before queueing this job, and a lagging replica would still show
      // it awaiting approval, which reads as cancelled.
      const current = await certificateRequestDAL.findById(certificateRequestId, certificateDAL.primaryNode());
      if (!current) return false;
      return isCertificateRequestNoLongerPending(current.status);
    };

    // DigiCert and GoDaddy attach the certificate later in their processors, so a pending order
    // must not be reported as issued.
    let certificateExistsAfterThisJob = true;
    let issuedCertificateId: string | undefined;
    let digicertReplacedCertificateId: string | null = null;
    let isFinalizedByDigiCert = false;
    // Infisical's own checks run before any CA call, so a failure there mustn't be reported as the CA's.
    let failureStage = CaOperationFailureStage.Infisical;
    let externalCaWaitStartedAt: Date | undefined;
    let acmOrderAcceptedSaved = Boolean(data.acmOrderAccepted);
    const markAcmOrderAccepted = async () => {
      if (!job || acmOrderAcceptedSaved) return;
      await job.updateData({ ...data, acmOrderAccepted: true });
      acmOrderAcceptedSaved = true;
    };

    try {
      logger.info(`Processing certificate issuance job for [certificateId=${certificateId}] [caId=${caId}]`);

      const requestAtStart =
        certificateRequestId && certificateRequestDAL
          ? await certificateRequestDAL.findById(certificateRequestId, certificateDAL.primaryNode())
          : undefined;
      if (requestAtStart && isCertificateRequestNoLongerPending(requestAtStart.status)) {
        logger.info(
          `Skipping issuance — certificate request is no longer pending [certificateRequestId=${certificateRequestId}]`
        );
        return;
      }

      if (!caId) {
        throw new NotFoundError({
          message: `Certificate authority ID is required for external CA certificate issuance`
        });
      }

      const requestMetadata = parseCertificateRequestMetadata(requestAtStart?.metadata);
      const venafiTppResume = VenafiTppCertificateRequestMetadataSchema.safeParse(requestMetadata).data?.venafiTpp;
      const awsPcaResume = AwsPcaCertificateRequestMetadataSchema.safeParse(requestMetadata).data?.awsPca;
      const azureAdCsResume = AzureAdCsCertificateRequestMetadataSchema.safeParse(requestMetadata).data?.azureAdCs;
      const gcpCasResume = GcpCasCertificateRequestMetadataSchema.safeParse(requestMetadata).data?.gcpCas;
      const externalCaResume = venafiTppResume ?? awsPcaResume ?? azureAdCsResume ?? gcpCasResume;
      const digicertDcvResume = DigiCertDcvRecheckMetadataSchema.safeParse(requestMetadata).data?.digicertDcv;
      if (externalCaResume) externalCaWaitStartedAt = new Date(externalCaResume.waitStartedAt);

      const savedUpstreamOrderId =
        venafiTppResume?.certificateDN ??
        awsPcaResume?.certificateArn ??
        azureAdCsResume?.requestId ??
        gcpCasResume?.certificateName;
      const resumesSubmittedOrder = Boolean(savedUpstreamOrderId ?? gcpCasResume?.sentToPool);
      const isAcmValidationRetry = Boolean(data.acmOrderAccepted);
      const assertOriginalUnchangedSinceRequest = async (originalCertificate: TCertificates) => {
        assertCertificateNotDeleted(originalCertificate);
        if (originalCertificate.revokedAt) {
          throw new BadRequestError({
            message: `Certificate '${originalCertificate.commonName ?? originalCertificate.id}' was revoked, so it wasn't renewed.`
          });
        }
        const requestedAt = requestAtStart?.createdAt;
        if (!requestedAt || !originalCertificate.renewedByCertificateId) return;
        if (requestAtStart?.enrollmentType === EnrollmentType.SCEP) return;
        const successor = await certificateDAL.findById(
          originalCertificate.renewedByCertificateId,
          certificateDAL.primaryNode()
        );
        if (successor && successor.createdAt > requestedAt) {
          throw new BadRequestError({
            message: `Certificate '${originalCertificate.commonName ?? originalCertificate.id}' was renewed by another request after this renewal was requested, so this renewal was stopped. Renew the newer certificate instead.`
          });
        }
      };
      const findOriginalCertificate = async () =>
        isRenewal && originalCertificateId
          ? certificateDAL.findById(originalCertificateId, certificateDAL.primaryNode())
          : undefined;
      let admittedApplicationId: string | null | undefined;
      let replacesCountedCertificate = false;
      if (!resumesSubmittedOrder && !isAcmValidationRetry) {
        const originalCertificate = await findOriginalCertificate();
        if (originalCertificate) await assertOriginalUnchangedSinceRequest(originalCertificate);
        admittedApplicationId = data.applicationId ?? originalCertificate?.applicationId;
        replacesCountedCertificate = Boolean(
          originalCertificate && (await replacesLiveCertificate(certificateDAL, originalCertificate.id))
        );
      }

      const ca = await certificateAuthorityDAL.findByIdWithAssociatedCa(caId);
      const resumePrivateKey =
        externalCaResume && requestAtStart?.encryptedPrivateKey
          ? await decryptPrivateKey(ca.projectId, requestAtStart.encryptedPrivateKey)
          : undefined;
      if (ca.status !== CaStatus.ACTIVE) {
        throw new BadRequestError({
          message:
            ca.status === CaStatus.DISABLED
              ? `Certificate Authority '${ca.name}' is disabled, so it can't issue certificates. Enable it and request the certificate again.`
              : `Certificate Authority '${ca.name}' isn't active, so it can't issue certificates.`
        });
      }

      if (customExtensions?.length) {
        assertCaSupportsCustomExtensions((ca.externalCa?.type ?? CaType.INTERNAL) as CaType, customExtensions.length);
      }

      const requiredTtl = caIssuanceRequiresQueuedTtl(ca.externalCa?.type as CaType | undefined)
        ? resolveEffectiveTtl({ requestTtl: ttl, flowDefaultTtl: "" })
        : "";

      if (
        ca.externalCa?.type === CaType.ZEROSSL &&
        requestAtStart?.status === CertificateRequestStatus.PENDING_VALIDATION
      ) {
        certificateExistsAfterThisJob = false;
        logger.info(
          `ZeroSSL order already transitioned to pending validation, skipping duplicate submission [certificateRequestId=${certificateRequestId}]`
        );
        return;
      }

      if (
        !replacesCountedCertificate &&
        !resumesSubmittedOrder &&
        !isAcmValidationRetry &&
        (admittedApplicationId || profileId) &&
        requestAtStart?.status !== CertificateRequestStatus.PENDING_VALIDATION
      ) {
        const project = await projectDAL.findById(ca.projectId, certificateDAL.primaryNode());
        if (!project) throw new NotFoundError({ message: "The project for this certificate authority was deleted" });
        await assertCertificatesPerApplicationLimit({
          resourceLimits: await getResourceLimits(licenseService, project.orgId),
          certificateDAL,
          projectId: ca.projectId,
          applicationId: admittedApplicationId,
          profileId
        });
      }

      // A SAN stored before names were written in punycode can't go into the CSR Infisical generates.
      // That fails at Infisical, not at the CA, so it is checked before the stage switches.
      if (
        !csr &&
        !resumesSubmittedOrder &&
        !digicertDcvResume &&
        caGeneratesCsrWithSans(ca.externalCa?.type as CaType | undefined)
      ) {
        toAltNameMappings(altNameEntries);
      }

      failureStage = CaOperationFailureStage.Ca;
      if (!externalCaResume) await setPending("Starting certificate issuance");

      const renewalLink = isRenewal && originalCertificateId ? { isRenewal: true, originalCertificateId } : {};
      let upstreamOrderSaved = Boolean(savedUpstreamOrderId);
      const trySaveExternalCaResumeState = async (
        buildMetadataPatch: (waitStartedAt: string) => Record<string, unknown>,
        privateKey?: string,
        upstreamOrderId?: string,
        onlyIfMetadataPath?: { path: string; is: string | null }
      ) => {
        if (!certificateRequestId || !certificateRequestDAL) return true;
        const startsWait = Boolean(upstreamOrderId) && !upstreamOrderSaved;
        const waitStartedAt = (!startsWait && externalCaWaitStartedAt) || new Date();
        const saved = await certificateRequestDAL.saveExternalCaResumeState(certificateRequestId, {
          metadataPatch: buildMetadataPatch(waitStartedAt.toISOString()),
          ...(privateKey && { encryptedPrivateKey: await encryptPrivateKey(ca.projectId, privateKey) }),
          ...(onlyIfMetadataPath && { onlyIfMetadataPath })
        });
        if (!saved) return false;
        externalCaWaitStartedAt = waitStartedAt;
        if (upstreamOrderId) upstreamOrderSaved = true;
        return true;
      };
      const saveExternalCaResumeState = async (
        buildMetadataPatch: (waitStartedAt: string) => Record<string, unknown>,
        privateKey?: string,
        upstreamOrderId?: string
      ) => {
        if (!(await trySaveExternalCaResumeState(buildMetadataPatch, privateKey, upstreamOrderId))) {
          throw new CertificateRequestCancelledError();
        }
      };

      if (ca.externalCa?.type === CaType.ACME) {
        let certificateCsr: string;
        let skLeaf: string = "";

        if (csr) {
          // Ensure CSR is in proper PEM format (handles raw base64 DER content)
          certificateCsr = ensureCsrPemFormat(csr);
        } else {
          const keyAlg = keyAlgorithmToAlgCfg(keyAlgorithm as CertKeyAlgorithm);
          const leafKeys = await crypto.nativeCrypto.subtle.generateKey(keyAlg, true, ["sign", "verify"]);
          const skLeafObj = crypto.nativeCrypto.KeyObject.from(leafKeys.privateKey);
          skLeaf = skLeafObj.export({ format: "pem", type: "pkcs8" }) as string;

          certificateCsr = await createAcmeOrderCsr({
            keys: leafKeys,
            signingAlgorithm: keyAlg,
            commonName,
            altNames: altNameEntries,
            organization,
            organizationalUnit,
            country,
            state,
            locality
          });
        }

        if (await isCancelled()) {
          logger.info(`Cancelled before ACME order [certificateRequestId=${certificateRequestId}]`);
          return;
        }

        let acmeResult;
        try {
          acmeResult = await runWithAcmeCancellation(signal, () =>
            runWithAcmeOrderTimeout(
              (timeoutSignal) =>
                acmeFns.orderCertificate({
                  caId,
                  profileId,
                  commonName: commonName || "",
                  altNames: altNames?.map((san) => san.value) || [],
                  csr: Buffer.from(certificateCsr),
                  csrPrivateKey: skLeaf,
                  keyUsages: keyUsages as CertKeyUsage[],
                  extendedKeyUsages: extendedKeyUsages as CertExtendedKeyUsage[],
                  ttl,
                  signatureAlgorithm,
                  keyAlgorithm,
                  isRenewal,
                  originalCertificateId,
                  onProgress: setPending,
                  isCancelled,
                  abortSignal: timeoutSignal
                }),
              ACME_ORDER_TIMEOUT_MS
            )
          );
        } catch (acmeError) {
          if (acmeError instanceof AcmeTransientError && job) {
            const acmeWaitStartedAt = data.acmeWaitStartedAt ?? new Date().toISOString();
            if (!data.acmeWaitStartedAt) await job.updateData({ ...data, acmeWaitStartedAt });
            externalCaWaitStartedAt = new Date(acmeWaitStartedAt);
            const recheckInMs = Math.max(acmeError.retryAfterMs ?? 0, EXTERNAL_CA_RECHECK_INTERVAL_MS);
            const retryAt = acmeError.retryAfterMs ? new Date(Date.now() + acmeError.retryAfterMs) : undefined;
            const fitsInLimit = Date.now() + recheckInMs < externalCaWaitStartedAt.getTime() + ACME_ORDER_TIMEOUT_MS;
            if (acmeError.isRateLimit && (!retryAt || !fitsInLimit)) {
              throw new AcmeRateLimitError(
                `ACME CA rate-limited the order: ${acmeError.message}${retryAt ? `. Retry after ${retryAt.toISOString()}` : ""}`
              );
            }
            const limitMinutes = ACME_ORDER_TIMEOUT_MS / 60_000;
            throw new ExternalCaPendingError({
              message: `Waiting to retry the ACME certificate authority: ${acmeError.message}`,
              timeoutMessage: retryAt
                ? `The ACME certificate authority asked to retry after ${retryAt.toISOString()}, past the ${limitMinutes} minute limit for an order. Last error: ${acmeError.message}`
                : `The ACME certificate authority didn't accept the order within ${limitMinutes} minutes. Last error: ${acmeError.message}`,
              waitLimitMs: ACME_ORDER_TIMEOUT_MS,
              retryAfterMs: recheckInMs
            });
          }
          if (isAcmeRateLimitError(acmeError)) {
            const message = acmeError instanceof Error ? acmeError.message : String(acmeError);
            throw new AcmeRateLimitError(`ACME CA rate-limited the order: ${message}`);
          }
          throw acmeError;
        }

        if (await isCancelled()) {
          logger.info(
            `Cancelled after ACME order — certificate exists at CA but will not be attached [certificateRequestId=${certificateRequestId}]`
          );
          return;
        }

        if (certificateRequestId && certificateRequestService && acmeResult?.id) {
          try {
            await certificateRequestService.attachCertificateToRequest({
              certificateRequestId,
              certificateId: acmeResult.id
            });
            issuedCertificateId = acmeResult.id;

            // Copy metadata from cert request to newly issued cert
            await copyMetadataFromRequestToCertificate(resourceMetadataDAL, {
              certificateRequestId,
              certificateId: acmeResult.id
            });

            logger.info(`Certificate attached to request [certificateRequestId=${certificateRequestId}]`);
          } catch (attachError) {
            logger.error(
              attachError,
              `Failed to attach certificate to request [certificateRequestId=${certificateRequestId}]`
            );
            try {
              await certificateRequestService.updateCertificateRequestStatus({
                certificateRequestId,
                status: CertificateRequestStatus.FAILED,
                operation: issuanceOperation,
                originalCertificateId,
                error: attachError,
                failureStage: CaOperationFailureStage.AttachingIssuedCertificate,
                errorMessage: `Failed to attach certificate: ${attachError instanceof Error ? attachError.message : String(attachError)}`
              });
            } catch (statusUpdateError) {
              logger.error(
                statusUpdateError,
                `Failed to update certificate request status [certificateRequestId=${certificateRequestId}]`
              );
            }
          }
        }
      } else if (ca.externalCa?.type === CaType.AZURE_AD_CS) {
        if (!externalCaResume) await setPending("Submitting the request to Azure AD CS");
        const template = await extractProfileTemplate(certificateProfileDAL, profileId);

        const azureParams = {
          caId,
          profileId,
          commonName: commonName || "",
          altNames: altNameEntries,
          keyUsages: keyUsages as CertKeyUsage[],
          extendedKeyUsages: extendedKeyUsages as CertExtendedKeyUsage[],
          validity: { ttl },
          signatureAlgorithm,
          keyAlgorithm: keyAlgorithm as CertKeyAlgorithm,
          isRenewal,
          originalCertificateId,
          template,
          ...(csr && { csr }),
          isCancelled,
          ...(azureAdCsResume && {
            resume: {
              requestId: azureAdCsResume.requestId,
              ...(resumePrivateKey && { privateKey: resumePrivateKey })
            }
          }),
          onSubmitted: ({ requestId, privateKey }: TAzureAdCsCertificateOrderResume) =>
            saveExternalCaResumeState(
              (waitStartedAt) => ({ azureAdCs: { requestId, waitStartedAt, ...renewalLink } }),
              privateKey,
              requestId
            )
        };

        if (await isCancelled()) {
          logger.info(`Cancelled before Azure AD CS order [certificateRequestId=${certificateRequestId}]`);
          return;
        }

        const azureResult = await azureAdCsFns.orderCertificate(azureParams);

        if (await isCancelled()) {
          logger.info(`Cancelled after Azure AD CS order [certificateRequestId=${certificateRequestId}]`);
          return;
        }

        if (certificateRequestId && certificateRequestService && azureResult?.certificateId) {
          try {
            await certificateRequestService.attachCertificateToRequest({
              certificateRequestId,
              certificateId: azureResult.certificateId
            });
            issuedCertificateId = azureResult.certificateId;

            await copyMetadataFromRequestToCertificate(resourceMetadataDAL, {
              certificateRequestId,
              certificateId: azureResult.certificateId
            });

            logger.info(`Certificate attached to request [certificateRequestId=${certificateRequestId}]`);
          } catch (attachError) {
            logger.error(
              attachError,
              `Failed to attach certificate to request [certificateRequestId=${certificateRequestId}]`
            );
            try {
              await certificateRequestService.updateCertificateRequestStatus({
                certificateRequestId,
                status: CertificateRequestStatus.FAILED,
                operation: issuanceOperation,
                originalCertificateId,
                error: attachError,
                failureStage: CaOperationFailureStage.AttachingIssuedCertificate,
                errorMessage: `Failed to attach certificate: ${attachError instanceof Error ? attachError.message : String(attachError)}`
              });
            } catch (statusUpdateError) {
              logger.error(
                statusUpdateError,
                `Failed to update certificate request status [certificateRequestId=${certificateRequestId}]`
              );
            }
          }
        }
      } else if (ca.externalCa?.type === CaType.ADCS) {
        await setPending("Submitting the request to Active Directory Certificate Service");
        const template = await extractProfileTemplate(certificateProfileDAL, profileId);

        const adcsParams = {
          customExtensions,
          caId,
          profileId,
          commonName: commonName || "",
          altNames: altNameEntries,
          keyUsages: keyUsages as CertKeyUsage[],
          extendedKeyUsages: extendedKeyUsages as CertExtendedKeyUsage[],
          validity: { ttl },
          signatureAlgorithm,
          keyAlgorithm: keyAlgorithm as CertKeyAlgorithm,
          isRenewal,
          originalCertificateId,
          template,
          ...(csr && { csr }),
          isCancelled
        };

        if (await isCancelled()) {
          logger.info(
            `Cancelled before Active Directory Certificate Service order [certificateRequestId=${certificateRequestId}]`
          );
          return;
        }

        const adcsResult = await adcsFns.orderCertificate(adcsParams);

        if (await isCancelled()) {
          logger.info(
            `Cancelled after Active Directory Certificate Service order [certificateRequestId=${certificateRequestId}]`
          );
          return;
        }

        if (certificateRequestId && certificateRequestService && adcsResult?.certificateId) {
          try {
            await certificateRequestService.attachCertificateToRequest({
              certificateRequestId,
              certificateId: adcsResult.certificateId
            });
            issuedCertificateId = adcsResult.certificateId;

            await copyMetadataFromRequestToCertificate(resourceMetadataDAL, {
              certificateRequestId,
              certificateId: adcsResult.certificateId
            });

            logger.info(`Certificate attached to request [certificateRequestId=${certificateRequestId}]`);
          } catch (attachError) {
            logger.error(
              attachError,
              `Failed to attach certificate to request [certificateRequestId=${certificateRequestId}]`
            );
            try {
              await certificateRequestService.updateCertificateRequestStatus({
                certificateRequestId,
                status: CertificateRequestStatus.FAILED,
                operation: issuanceOperation,
                originalCertificateId,
                error: attachError,
                failureStage: CaOperationFailureStage.AttachingIssuedCertificate,
                errorMessage: `Failed to attach certificate: ${attachError instanceof Error ? attachError.message : String(attachError)}`
              });
            } catch (statusUpdateError) {
              logger.error(
                statusUpdateError,
                `Failed to update certificate request status [certificateRequestId=${certificateRequestId}]`
              );
            }
          }
        }
      } else if (ca.externalCa?.type === CaType.AWS_ACM_PUBLIC_CA) {
        await setPending("Submitting the request to AWS ACM Public CA");
        const acmParams = {
          caId,
          profileId,
          certificateId,
          commonName: commonName || "",
          altNames: altNameEntries,
          keyUsages,
          extendedKeyUsages,
          validity: { ttl },
          signatureAlgorithm,
          keyAlgorithm: keyAlgorithm as CertKeyAlgorithm,
          isRenewal,
          originalCertificateId,
          ...(csr && { csr }),
          organization,
          organizationalUnit,
          country,
          state,
          locality,
          isCancelled,
          onRenewalAccepted: markAcmOrderAccepted,
          renewalAccepted: isAcmValidationRetry,
          onOrderAccepted: markAcmOrderAccepted,
          canWriteForRenewal: async ({ submitsRenewal }: { submitsRenewal: boolean }) => {
            if (submitsRenewal && (await isCancelled())) throw new CertificateRequestCancelledError();
            const originalCertificate = await findOriginalCertificate();
            if (!originalCertificate) return true;
            if (!submitsRenewal) return !originalCertificate.deletedAt;
            failureStage = CaOperationFailureStage.Infisical;
            await assertOriginalUnchangedSinceRequest(originalCertificate);
            failureStage = CaOperationFailureStage.Ca;
            return true;
          }
        };

        if (await isCancelled()) {
          logger.info(`Cancelled before AWS ACM Public CA order [certificateRequestId=${certificateRequestId}]`);
          return;
        }

        const acmResult = await awsAcmPublicCaFns.orderCertificate(acmParams).catch((error: unknown) => {
          if (isAwsTransientError(error)) throw awsTransientCaError("AWS Certificate Manager", error as Error);
          throw error;
        });

        if (await isCancelled()) {
          logger.info(`Cancelled after AWS ACM Public CA order [certificateRequestId=${certificateRequestId}]`);
          return;
        }

        if (certificateRequestId && certificateRequestService && acmResult?.certificateId) {
          try {
            await certificateRequestService.attachCertificateToRequest({
              certificateRequestId,
              certificateId: acmResult.certificateId
            });
            issuedCertificateId = acmResult.certificateId;

            await copyMetadataFromRequestToCertificate(resourceMetadataDAL, {
              certificateRequestId,
              certificateId: acmResult.certificateId
            });

            logger.info(`Certificate attached to request [certificateRequestId=${certificateRequestId}]`);
          } catch (attachError) {
            logger.error(
              attachError,
              `Failed to attach certificate to request [certificateRequestId=${certificateRequestId}]`
            );
            try {
              await certificateRequestService.updateCertificateRequestStatus({
                certificateRequestId,
                status: CertificateRequestStatus.FAILED,
                operation: issuanceOperation,
                originalCertificateId,
                error: attachError,
                failureStage: CaOperationFailureStage.AttachingIssuedCertificate,
                errorMessage: `Failed to attach certificate: ${attachError instanceof Error ? attachError.message : String(attachError)}`
              });
            } catch (statusUpdateError) {
              logger.error(
                statusUpdateError,
                `Failed to update certificate request status [certificateRequestId=${certificateRequestId}]`
              );
            }
          }
        }
      } else if (ca.externalCa?.type === CaType.AWS_PCA) {
        if (!externalCaResume) await setPending("Submitting the request to AWS Private CA");
        const awsPcaParams = {
          caId,
          profileId,
          idempotencyKey: certificateId,
          commonName: commonName || "",
          altNames: altNameEntries,
          keyUsages: keyUsages as CertKeyUsage[],
          extendedKeyUsages: extendedKeyUsages as CertExtendedKeyUsage[],
          validity: { ttl: requiredTtl },
          signatureAlgorithm,
          keyAlgorithm: keyAlgorithm as CertKeyAlgorithm,
          isRenewal,
          originalCertificateId,
          ...(csr && { csr }),
          organization,
          organizationalUnit,
          country,
          state,
          locality,
          basicConstraints,
          customExtensions,
          isCancelled,
          ...(awsPcaResume && {
            resume: {
              certificateArn: awsPcaResume.certificateArn,
              ...(resumePrivateKey && { privateKey: resumePrivateKey })
            }
          }),
          onSubmitted: async ({ certificateArn, privateKey }: TAwsPcaCertificateOrderResume) => {
            await saveExternalCaResumeState(
              (waitStartedAt) => ({ awsPca: { certificateArn, waitStartedAt, ...renewalLink } }),
              privateKey,
              certificateArn
            );
          }
        };

        if (await isCancelled()) {
          logger.info(`Cancelled before AWS Private CA order [certificateRequestId=${certificateRequestId}]`);
          return;
        }

        const awsPcaResult = await awsPcaFns.orderCertificate(awsPcaParams);

        if (await isCancelled()) {
          logger.info(`Cancelled after AWS Private CA order [certificateRequestId=${certificateRequestId}]`);
          return;
        }

        if (certificateRequestId && certificateRequestService && awsPcaResult?.certificateId) {
          try {
            await certificateRequestService.attachCertificateToRequest({
              certificateRequestId,
              certificateId: awsPcaResult.certificateId
            });
            issuedCertificateId = awsPcaResult.certificateId;

            await copyMetadataFromRequestToCertificate(resourceMetadataDAL, {
              certificateRequestId,
              certificateId: awsPcaResult.certificateId
            });

            logger.info(`Certificate attached to request [certificateRequestId=${certificateRequestId}]`);
          } catch (attachError) {
            logger.error(
              attachError,
              `Failed to attach certificate to request [certificateRequestId=${certificateRequestId}]`
            );
            try {
              await certificateRequestService.updateCertificateRequestStatus({
                certificateRequestId,
                status: CertificateRequestStatus.FAILED,
                operation: issuanceOperation,
                originalCertificateId,
                error: attachError,
                failureStage: CaOperationFailureStage.AttachingIssuedCertificate,
                errorMessage: `Failed to attach certificate: ${attachError instanceof Error ? attachError.message : String(attachError)}`
              });
            } catch (statusUpdateError) {
              logger.error(
                statusUpdateError,
                `Failed to update certificate request status [certificateRequestId=${certificateRequestId}]`
              );
            }
          }
        }
      } else if (ca.externalCa?.type === CaType.GCP_CAS) {
        if (!externalCaResume) await setPending("Submitting the request to Google Cloud CA Service");
        const gcpCasRunId = crypto.nativeCrypto.randomUUID();
        const gcpCasParams = {
          caId,
          profileId,
          idempotencyKey: certificateRequestId ?? certificateId,
          commonName: commonName || "",
          altNames: (altNames || []) as Array<{ type: CertSubjectAlternativeNameType; value: string }>,
          keyUsages: keyUsages as CertKeyUsage[],
          extendedKeyUsages: extendedKeyUsages as CertExtendedKeyUsage[],
          validity: { ttl: requiredTtl },
          signatureAlgorithm,
          keyAlgorithm: keyAlgorithm as CertKeyAlgorithm,
          isRenewal,
          originalCertificateId,
          ...(csr && { csr }),
          organization,
          organizationalUnit,
          country,
          state,
          locality,
          basicConstraints,
          isCancelled,
          ...(gcpCasResume && {
            resume: gcpCasResume.sentToPool
              ? {
                  privateKey: resumePrivateKey,
                  sentToPool: gcpCasResume.sentToPool,
                  certificateName: gcpCasResume.certificateName
                }
              : { privateKey: resumePrivateKey }
          }),
          // A save with sentToPool marks the claim as this run's. A run releases the claim only while it still holds
          // it, since a run that took it over may have sent the create.
          onSubmitted: async ({
            sentToPool,
            certificateName,
            privateKey,
            recheckOriginal
          }: TGcpCasCertificateOrderResume) => {
            const gcpCasPatch = (waitStartedAt: string) => ({
              gcpCas: {
                sentToPool,
                certificateName,
                ...(sentToPool && { claimedBy: gcpCasRunId }),
                waitStartedAt,
                ...renewalLink
              }
            });

            if (!sentToPool) {
              await trySaveExternalCaResumeState(gcpCasPatch, privateKey, certificateName, {
                path: "gcpCas.claimedBy",
                is: gcpCasRunId
              });
              return;
            }
            if (certificateName || (gcpCasResume?.sentToPool && !recheckOriginal)) {
              await saveExternalCaResumeState(gcpCasPatch, privateKey, certificateName);
              return;
            }
            if (recheckOriginal) {
              const originalCertificate = await findOriginalCertificate();
              if (originalCertificate) {
                failureStage = CaOperationFailureStage.Infisical;
                await assertOriginalUnchangedSinceRequest(originalCertificate);
                failureStage = CaOperationFailureStage.Ca;
              }
              await saveExternalCaResumeState(gcpCasPatch, privateKey, certificateName);
              return;
            }

            const originalCertificate = await findOriginalCertificate();
            if (originalCertificate) {
              failureStage = CaOperationFailureStage.Infisical;
              await assertOriginalUnchangedSinceRequest(originalCertificate);
              failureStage = CaOperationFailureStage.Ca;
            }
            const claimed = await trySaveExternalCaResumeState(gcpCasPatch, privateKey, certificateName, {
              path: "gcpCas.claimedBy",
              is: null
            });
            if (claimed) return;
            if (await isCancelled()) throw new CertificateRequestCancelledError();
            failureStage = CaOperationFailureStage.Infisical;
            throw new RetryableCaError(
              "Another attempt was already sending the certificate request to Google Cloud CA Service, so this attempt didn't send it."
            );
          }
        };

        if (await isCancelled()) {
          logger.info(`Cancelled before Google Cloud CA Service order [certificateRequestId=${certificateRequestId}]`);
          return;
        }

        const gcpCasResult = await gcpCasFns.orderCertificate(gcpCasParams);

        if (await isCancelled()) {
          logger.info(`Cancelled after Google Cloud CA Service order [certificateRequestId=${certificateRequestId}]`);
          return;
        }

        if (certificateRequestId && certificateRequestService && gcpCasResult?.certificateId) {
          try {
            await certificateRequestService.attachCertificateToRequest({
              certificateRequestId,
              certificateId: gcpCasResult.certificateId
            });
            issuedCertificateId = gcpCasResult.certificateId;

            await copyMetadataFromRequestToCertificate(resourceMetadataDAL, {
              certificateRequestId,
              certificateId: gcpCasResult.certificateId
            });

            logger.info(`Certificate attached to request [certificateRequestId=${certificateRequestId}]`);
          } catch (attachError) {
            logger.error(
              attachError,
              `Failed to attach certificate to request [certificateRequestId=${certificateRequestId}]`
            );
            try {
              await certificateRequestService.updateCertificateRequestStatus({
                certificateRequestId,
                status: CertificateRequestStatus.FAILED,
                operation: issuanceOperation,
                originalCertificateId,
                error: attachError,
                failureStage: CaOperationFailureStage.AttachingIssuedCertificate,
                errorMessage: `Failed to attach certificate: ${attachError instanceof Error ? attachError.message : String(attachError)}`
              });
            } catch (statusUpdateError) {
              logger.error(
                statusUpdateError,
                `Failed to update certificate request status [certificateRequestId=${certificateRequestId}]`
              );
            }
          }
        }
      } else if (ca.externalCa?.type === CaType.DIGICERT) {
        if (!certificateRequestId || !certificateRequestDAL) {
          throw new NotFoundError({
            message: "DigiCert issuance requires a certificate request and request DAL"
          });
        }

        await setPending("Submitting the request to DigiCert");

        let renewalOfOrderId: number | undefined;
        if (isRenewal && originalCertificateId) {
          const originalCert = await certificateDAL.findById(originalCertificateId);
          const parsedMetadata = DigiCertExternalMetadataSchema.safeParse(originalCert?.externalMetadata);
          if (parsedMetadata.success) {
            renewalOfOrderId = parsedMetadata.data.orderId;
          } else if (externalConfiguration?.reissue) {
            throw new BadRequestError({
              message: "This certificate has no DigiCert order to reissue. Place a new order instead."
            });
          } else {
            logger.warn(
              `DigiCert renewal requested but previous certificate has no DigiCert order reference in externalMetadata — falling back to a new order [originalCertificateId=${originalCertificateId}]`
            );
          }
        }

        if (await isCancelled()) {
          logger.info(`Cancelled before DigiCert order [certificateRequestId=${certificateRequestId}]`);
          return;
        }

        const digicertRequest = {
          caId,
          commonName: commonName || "",
          altNames: altNameEntries,
          signatureAlgorithm,
          keyAlgorithm: keyAlgorithm as CertKeyAlgorithm,
          ...(csr && { csr })
        };

        let domainValidationFailures: string[] = [];
        const withRenewalMetadata = (metadata: TDigiCertCertificateRequestMetadata) => ({
          ...metadata,
          digicert: {
            ...metadata.digicert,
            ...(isRenewal && originalCertificateId ? { isRenewal: true, originalCertificateId } : {}),
            ...(domainValidationFailures.length ? { domainValidationFailures } : {})
          }
        });

        const validateDomainsBeforeOrder: TDigiCertBeforeOrderHook = async (order) => {
          const { failures, unconfirmedDomainIds } = await digicertDomainValidation.validateDomainsBeforeOrder({
            ...order,
            onProgress: setPending,
            isCancelled,
            recheckDomainIds: digicertDcvResume?.domainIds
          });
          domainValidationFailures = failures;
          if (await isCancelled()) throw new CertificateRequestCancelledError();

          const unconfirmedZones = Object.keys(unconfirmedDomainIds);
          const dcvWaitStartedAt = digicertDcvResume?.waitStartedAt ?? new Date().toISOString();
          if (
            unconfirmedZones.length &&
            job &&
            token &&
            Date.now() + DCV_RECHECK_INTERVAL_MS < Date.parse(dcvWaitStartedAt) + DCV_RECHECK_WINDOW_MS
          ) {
            const saved = await certificateRequestDAL.saveExternalCaResumeState(certificateRequestId, {
              metadataPatch: { digicertDcv: { domainIds: unconfirmedDomainIds, waitStartedAt: dcvWaitStartedAt } }
            });
            if (!saved) throw new CertificateRequestCancelledError();
            externalCaWaitStartedAt = new Date(dcvWaitStartedAt);
            throw new ExternalCaPendingError({
              message: `Waiting for DigiCert to confirm the persistent DNS TXT record for ${unconfirmedZones.join(", ")}`,
              timeoutMessage: `DigiCert didn't confirm the persistent DNS TXT record for ${unconfirmedZones.join(", ")}. Request the certificate again.`,
              waitLimitMs: DCV_RECHECK_WINDOW_MS + DCV_RECHECK_INTERVAL_MS,
              retryAfterMs: DCV_RECHECK_INTERVAL_MS
            });
          }
          await setPending("Submitting the request to DigiCert");
        };
        const withDomainValidationFailures = (error: unknown) => {
          if (error instanceof Error && !(error instanceof ExternalCaPendingError)) {
            // eslint-disable-next-line no-param-reassign
            error.message = appendDomainValidationFailures(error.message, domainValidationFailures);
          }
          return error;
        };

        const isReissue = Boolean(
          externalConfiguration?.reissue && renewalOfOrderId !== undefined && originalCertificateId
        );
        let encryptedPrivateKey: Buffer | undefined;
        let isReissueHandedOff = false;

        const digicertResult =
          isReissue && renewalOfOrderId !== undefined && originalCertificateId
            ? await digicertFns
                .reissueCertificate({
                  ...digicertRequest,
                  orderId: renewalOfOrderId,
                  ttl: requiredTtl,
                  originalCertificateId,
                  onBeforeOrder: validateDomainsBeforeOrder,
                  onBeforeSubmit: async ({ metadata, privateKey }) => {
                    encryptedPrivateKey = privateKey ? await encryptPrivateKey(ca.projectId, privateKey) : undefined;
                    const transitioned = await certificateRequestDAL.transitionToPendingValidation(
                      certificateRequestId,
                      {
                        metadata: JSON.stringify(withRenewalMetadata(metadata)),
                        ...(encryptedPrivateKey && { encryptedPrivateKey })
                      }
                    );
                    if (!transitioned) throw new CertificateRequestCancelledError();
                    isReissueHandedOff = true;
                  }
                })
                .catch(async (error: unknown) => {
                  if (!isReissueHandedOff || isBadRequestError(error)) throw withDomainValidationFailures(error);
                  logger.warn(
                    error,
                    `DigiCert did not confirm the reissue, leaving it to the order poller [certificateRequestId=${certificateRequestId}] [orderId=${renewalOfOrderId}]`
                  );
                  await setPending(
                    `DigiCert didn't confirm the reissue on order #${renewalOfOrderId}. Checking the order for the result.`
                  );
                  return null;
                })
            : await digicertFns
                .orderCertificate({
                  ...digicertRequest,
                  ttl: requiredTtl,
                  ...(renewalOfOrderId !== undefined && { renewalOfOrderId }),
                  onBeforeOrder: validateDomainsBeforeOrder
                })
                .catch((error: unknown) => {
                  throw withDomainValidationFailures(error);
                });

        if (!digicertResult) {
          certificateExistsAfterThisJob = false;
          return;
        }

        if (await isCancelled()) {
          logger.info(
            `Cancelled after DigiCert order — order placed at CA but will not be tracked locally [certificateRequestId=${certificateRequestId}]`
          );
          if (isReissue) await digicertFns.cancelReissue({ caId, orderId: digicertResult.orderId });
          return;
        }

        if (isReissue) {
          if (digicertResult.immediateCertificateId) {
            await certificateRequestDAL.updateById(certificateRequestId, {
              metadata: JSON.stringify(withRenewalMetadata(digicertResult.metadata))
            });
          }
        } else {
          if (digicertResult.privateKey) {
            encryptedPrivateKey = await encryptPrivateKey(ca.projectId, digicertResult.privateKey);
          }

          const transitioned = await certificateRequestDAL.transitionToPendingValidation(certificateRequestId, {
            metadata: JSON.stringify(withRenewalMetadata(digicertResult.metadata)),
            ...(encryptedPrivateKey && { encryptedPrivateKey })
          });

          if (!transitioned) {
            logger.info(
              `Skipping DigiCert validation transition — request is no longer pending [certificateRequestId=${certificateRequestId}]`
            );
            return;
          }
        }

        if (digicertResult.immediateCertificateId) {
          try {
            let attachedRequest: TCertificateRequests | null = null;
            const digicertAttach = await digicertFns.fetchAndAttachIssuedCertificate({
              caId,
              certificateRequest: {
                id: certificateRequestId,
                profileId,
                commonName: commonName || "",
                altNames: altNames?.map((san) => san.value).join(",") ?? null,
                keyUsages: keyUsages ?? null,
                extendedKeyUsages: extendedKeyUsages ?? null,
                keyAlgorithm,
                signatureAlgorithm
              },
              digicertCertificateId: digicertResult.immediateCertificateId,
              digicertOrderId: digicertResult.orderId,
              encryptedPrivateKey,
              isRenewal,
              originalCertificateId,
              applicationId: data.applicationId,
              onAttachCertificate: async (certId, tx) => {
                attachedRequest = await certificateRequestDAL.attachCertificateIfUnlinked(
                  certificateRequestId,
                  certId,
                  tx
                );
                return Boolean(attachedRequest);
              }
            });
            const attachedCertificateId = digicertAttach.certificateId;
            if (!attachedCertificateId) {
              certificateExistsAfterThisJob = false;
              logger.info(
                `Skipping DigiCert immediate attachment — request is no longer pending validation [certificateRequestId=${certificateRequestId}]`
              );
              return;
            }
            if (attachedRequest && certificateRequestService) {
              await certificateRequestService.recordApprovedRenewalIssued({
                certificateRequest: attachedRequest,
                certificateId: attachedCertificateId
              });
            }
            issuedCertificateId = attachedCertificateId;
            digicertReplacedCertificateId = digicertAttach.replacedCertificateId;
            isFinalizedByDigiCert = true;

            logger.info(
              `DigiCert order issued immediately (pre-validated domains), attached certificate [certificateRequestId=${certificateRequestId}] [certificateId=${attachedCertificateId}]`
            );
          } catch (finaliseError) {
            certificateExistsAfterThisJob = false;
            logger.error(
              finaliseError,
              `DigiCert immediate finalisation failed, will be retried by polling queue [certificateRequestId=${certificateRequestId}]`
            );
          }
        } else {
          certificateExistsAfterThisJob = false;
          await setPending(
            [
              `DigiCert is processing the request — order #${digicertResult.metadata.digicert.orderId}`,
              ...domainValidationFailures
            ].join(". ")
          );
          logger.info(
            `DigiCert order placed, awaiting validation [certificateRequestId=${certificateRequestId}] [orderId=${digicertResult.metadata.digicert.orderId}]`
          );
        }
      } else if (ca.externalCa?.type === CaType.GODADDY) {
        if (!certificateRequestId || !certificateRequestDAL) {
          throw new NotFoundError({
            message: "GoDaddy issuance requires a certificate request and request DAL"
          });
        }

        await setPending("Submitting the request to GoDaddy");

        let renewalOfCertificateId: string | undefined;
        if (isRenewal && originalCertificateId) {
          const originalCert = await certificateDAL.findById(originalCertificateId);
          const parsedMetadata = GoDaddyExternalMetadataSchema.safeParse(originalCert?.externalMetadata);
          if (parsedMetadata.success) {
            renewalOfCertificateId = parsedMetadata.data.certificateId;
          } else {
            logger.warn(
              `GoDaddy renewal requested but previous certificate has no GoDaddy reference in externalMetadata — falling back to a new order [originalCertificateId=${originalCertificateId}]`
            );
          }
        }

        if (await isCancelled()) {
          logger.info(`Cancelled before GoDaddy order [certificateRequestId=${certificateRequestId}]`);
          return;
        }

        const godaddyResult = await godaddyFns.orderCertificate({
          caId,
          commonName: commonName || "",
          altNames: altNameEntries,
          signatureAlgorithm,
          keyAlgorithm: keyAlgorithm as CertKeyAlgorithm,
          ttl: requiredTtl,
          ...(csr && { csr }),
          ...(renewalOfCertificateId && { renewalOfCertificateId })
        });

        if (await isCancelled()) {
          logger.info(
            `Cancelled after GoDaddy order — order placed at CA but will not be tracked locally [certificateRequestId=${certificateRequestId}]`
          );
          return;
        }

        const encryptedPrivateKey = godaddyResult.privateKey
          ? await encryptPrivateKey(ca.projectId, godaddyResult.privateKey)
          : undefined;

        const metadataWithRenewal = {
          ...godaddyResult.metadata,
          godaddy: {
            ...godaddyResult.metadata.godaddy,
            ...(isRenewal && originalCertificateId ? { isRenewal: true, originalCertificateId } : {})
          }
        };

        const transitioned = await certificateRequestDAL.transitionToPendingValidation(certificateRequestId, {
          metadata: JSON.stringify(metadataWithRenewal),
          ...(encryptedPrivateKey && { encryptedPrivateKey })
        });

        if (!transitioned) {
          logger.info(
            `Skipping GoDaddy validation transition — request is no longer pending [certificateRequestId=${certificateRequestId}]`
          );
          return;
        }

        certificateExistsAfterThisJob = false;
        await setPending(
          `GoDaddy is processing the request — certificate ${godaddyResult.metadata.godaddy.certificateId}`
        );
        logger.info(
          `GoDaddy order placed, awaiting validation [certificateRequestId=${certificateRequestId}] [godaddyCertificateId=${godaddyResult.metadata.godaddy.certificateId}]`
        );
      } else if (ca.externalCa?.type === CaType.ZEROSSL) {
        if (!certificateRequestId || !certificateRequestDAL) {
          throw new NotFoundError({
            message: "ZeroSSL issuance requires a certificate request and request DAL"
          });
        }

        if (await isCancelled()) {
          logger.info(`Cancelled before ZeroSSL order [certificateRequestId=${certificateRequestId}]`);
          return;
        }

        await setPending("Submitting the request to ZeroSSL");

        const zerosslResult = await zerosslFns.orderCertificate({
          caId,
          commonName: commonName || "",
          altNames: altNameEntries,
          keyAlgorithm: keyAlgorithm as CertKeyAlgorithm,
          ttl: requiredTtl,
          ...(csr && { csr })
        });

        const metadataWithRenewal = {
          ...zerosslResult.metadata,
          zerossl: {
            ...zerosslResult.metadata.zerossl,
            ...(isRenewal && originalCertificateId ? { isRenewal: true, originalCertificateId } : {})
          }
        };

        try {
          const transitioned = await certificateRequestDAL.transitionToPendingValidation(certificateRequestId, {
            metadata: JSON.stringify(metadataWithRenewal),
            ...(zerosslResult.encryptedPrivateKey && { encryptedPrivateKey: zerosslResult.encryptedPrivateKey })
          });

          if (!transitioned) {
            logger.info(
              `Skipping ZeroSSL validation transition because request is no longer pending, attempting upstream cancel [certificateRequestId=${certificateRequestId}] [zerosslCertificateId=${zerosslResult.certificateId}]`
            );
            await zerosslFns.cancelOrderBestEffort({ caId, certificateId: zerosslResult.certificateId });
            return;
          }
        } catch (postOrderError) {
          await zerosslFns.cancelOrderBestEffort({ caId, certificateId: zerosslResult.certificateId });
          throw postOrderError;
        }

        certificateExistsAfterThisJob = false;

        try {
          if (zerosslResult.dcvRecords.length > 0) {
            const dcvResult = await zerosslFns.provisionAndVerifyCnameDcv({
              caId,
              certificateId: zerosslResult.certificateId,
              records: zerosslResult.dcvRecords,
              onProgress: setPending,
              isCancelled
            });

            const dcvOutcome = buildZeroSslDcvOutcome({
              metadata: metadataWithRenewal,
              dcvResult,
              certificateId: zerosslResult.certificateId,
              pendingMessage: zerosslResult.pendingMessage
            });
            await certificateRequestDAL.updateMetadataIfPending(certificateRequestId, dcvOutcome.metadata);
            await setPending(dcvOutcome.pendingMessage);
          } else {
            await setPending(zerosslResult.pendingMessage);
          }
        } catch (postTransitionError) {
          logger.warn(
            `ZeroSSL post-transition validation setup failed; falling back to polling/manual validation [certificateRequestId=${certificateRequestId}] [zerosslCertificateId=${zerosslResult.certificateId}]: ${postTransitionError instanceof Error ? postTransitionError.message : String(postTransitionError)}`
          );
          await setPending(zerosslResult.pendingMessage).catch(() => undefined);
        }

        logger.info(
          `ZeroSSL order placed, awaiting validation [certificateRequestId=${certificateRequestId}] [zerosslCertificateId=${zerosslResult.certificateId}] [autoDcvRecords=${zerosslResult.dcvRecords.length}]`
        );
      } else if (ca.externalCa?.type === CaType.VENAFI_TPP) {
        if (!externalCaResume) await setPending("Submitting the request to Venafi TPP");
        const venafiTppParams = {
          caId,
          profileId,
          commonName: commonName || "",
          altNames: altNameEntries,
          keyUsages: keyUsages as CertKeyUsage[],
          extendedKeyUsages: extendedKeyUsages as CertExtendedKeyUsage[],
          validity: { ttl: requiredTtl },
          signatureAlgorithm,
          keyAlgorithm: keyAlgorithm as CertKeyAlgorithm,
          isRenewal,
          originalCertificateId,
          ...(csr && { csr }),
          organization,
          organizationalUnit,
          country,
          state,
          locality,
          isCancelled,
          ...(venafiTppResume && {
            resume: {
              certificateDN: venafiTppResume.certificateDN,
              ...(resumePrivateKey && { privateKey: resumePrivateKey })
            }
          }),
          onSubmitted: ({ certificateDN, privateKey }: { certificateDN?: string; privateKey?: string }) =>
            saveExternalCaResumeState(
              (waitStartedAt) => ({ venafiTpp: { certificateDN, waitStartedAt, ...renewalLink } }),
              privateKey,
              certificateDN
            )
        };

        if (await isCancelled()) {
          logger.info(`Cancelled before Venafi TPP order [certificateRequestId=${certificateRequestId}]`);
          return;
        }

        const venafiTppResult = await venafiTppFns.orderCertificate(venafiTppParams);

        if (await isCancelled()) {
          logger.info(`Cancelled after Venafi TPP order [certificateRequestId=${certificateRequestId}]`);
          return;
        }

        if (certificateRequestId && certificateRequestService && venafiTppResult?.certificateId) {
          try {
            await certificateRequestService.attachCertificateToRequest({
              certificateRequestId,
              certificateId: venafiTppResult.certificateId
            });
            issuedCertificateId = venafiTppResult.certificateId;

            await copyMetadataFromRequestToCertificate(resourceMetadataDAL, {
              certificateRequestId,
              certificateId: venafiTppResult.certificateId
            });

            logger.info(`Certificate attached to request [certificateRequestId=${certificateRequestId}]`);
          } catch (attachError) {
            logger.error(
              attachError,
              `Failed to attach certificate to request [certificateRequestId=${certificateRequestId}]`
            );
            try {
              await certificateRequestService.updateCertificateRequestStatus({
                certificateRequestId,
                status: CertificateRequestStatus.FAILED,
                operation: issuanceOperation,
                originalCertificateId,
                error: attachError,
                failureStage: CaOperationFailureStage.AttachingIssuedCertificate,
                errorMessage: `Failed to attach certificate: ${attachError instanceof Error ? attachError.message : String(attachError)}`
              });
            } catch (statusUpdateError) {
              logger.error(
                statusUpdateError,
                `Failed to update certificate request status [certificateRequestId=${certificateRequestId}]`
              );
            }
          }
        }
      }

      logger.info(
        `Successfully processed certificate issuance job with [certificateId=${certificateId}] [caId=${caId}]`
      );

      const scopedApplicationId = await applyAsyncIssuedCertificateSettings(
        {
          certificateDAL,
          certificateProfileDAL,
          pkiApplicationProfileDAL,
          apiEnrollmentConfigDAL,
          certificateSyncDAL,
          pkiSyncDAL,
          pkiSyncQueue
        },
        {
          issuedCertificateId,
          applicationId: data.applicationId,
          isRenewal,
          originalCertificateId,
          profileId,
          ttl,
          certificateRequestId,
          caFinalizedRenewal: isFinalizedByDigiCert
            ? { replacedCertificateId: digicertReplacedCertificateId }
            : undefined
        }
      );

      try {
        // The job's certificateId is an order id minted before issuance, not a certificate row, so the
        // alert has to target the certificate the CA actually produced.
        if (certificateExistsAfterThisJob && issuedCertificateId) {
          await pkiAlertV2Queue?.queueCertificateEvent({
            certificateId: issuedCertificateId,
            projectId: ca.projectId,
            eventType: isRenewal ? PkiAlertEventType.RENEWAL : PkiAlertEventType.ISSUANCE,
            applicationId: scopedApplicationId
          });
        }
      } catch {
        logger.debug("Failed to queue PKI alert event for async certificate issuance");
      }

      if (certificateExistsAfterThisJob && issuedCertificateId) {
        await certificateAlertEventEmitter.notify({
          certificateId: issuedCertificateId,
          projectId: ca.projectId,
          eventType: getIssuanceAlertEvent(isRenewal),
          applicationId: scopedApplicationId
        });
      }

      if (certificateExistsAfterThisJob) {
        const telemetryProfile = profileId ? await certificateProfileDAL?.findById(profileId) : undefined;

        await reportCertificateIssued({
          telemetryService,
          projectDAL,
          projectId: ca.projectId,
          profileId,
          applicationId: scopedApplicationId,
          enrollmentType: telemetryProfile?.enrollmentType ?? EnrollmentType.API,
          operation: issuanceOperation
        });
      }
    } catch (caught: unknown) {
      const recheckInMs =
        caught instanceof ExternalCaPendingError && externalCaWaitStartedAt
          ? caught.nextRecheckInMs(externalCaWaitStartedAt.getTime())
          : undefined;
      if (caught instanceof ExternalCaPendingError && job && token && recheckInMs !== undefined) {
        await setPending(caught.message);
        logger.info(
          `External CA hasn't issued the certificate yet, checking again in ${Math.ceil(recheckInMs / 1000)}s [certificateRequestId=${certificateRequestId}] [caId=${caId}]`
        );
        await job.moveToDelayed(Date.now() + recheckInMs, token);
        throw new DelayedError();
      }

      const error =
        caught instanceof ExternalCaPendingError ? new BadRequestError({ message: caught.timeoutMessage }) : caught;

      if (error instanceof CertificateRequestCancelledError) {
        logger.info(
          `Certificate issuance aborted — request was cancelled before persistence [certificateRequestId=${certificateRequestId}]`
        );
        throw new UnrecoverableError(error.message);
      }

      // AcmPendingError signals that an ACM operation (DNS validation, renewal, export) is still
      // in flight. Don't mark the request as FAILED on every poll — only after the queue exhausts attempts.
      const isRetryable = error instanceof AcmPendingError;
      if (isRetryable) {
        await markAcmOrderAccepted();
        await setPending(`AWS ACM is validating DNS records — ${error.message}`);
        logger.info(
          `Certificate issuance pending ACM operation — will retry [certificateId=${certificateId}] [caId=${caId}]`
        );
        throw error;
      }

      if (error instanceof RetryableCaError && attemptsMade + 1 < (job?.opts?.attempts ?? 1)) {
        await setPending(`Retrying shortly: ${error.message}`);
        logger.info(
          `Certificate issuance hit a temporary CA error, retrying [certificateRequestId=${certificateRequestId}] [caId=${caId}]`
        );
        throw error;
      }

      logger.error(error, `Certificate issuance job failed for [certificateId=${certificateId}] [caId=${caId}]`);

      const isAcmeTerminal =
        error instanceof AcmeOrderTimeoutError ||
        error instanceof AcmeRateLimitError ||
        error instanceof AcmeOrderFinalizedError;

      if (certificateRequestId && certificateRequestService) {
        try {
          const errorMessage = error instanceof Error ? error.message : String(error);
          await certificateRequestService.updateCertificateRequestStatus({
            certificateRequestId,
            status: CertificateRequestStatus.FAILED,
            operation: issuanceOperation,
            originalCertificateId,
            error,
            failureStage,
            errorMessage: isAcmeTerminal
              ? errorMessage
              : `Certificate issuance failed: ${error instanceof RetryableCaError ? `${errorMessage.endsWith(".") ? errorMessage : `${errorMessage}.`} Request the certificate again in a few minutes.` : errorMessage}`
          });
          logger.info(`Updated certificate request ${certificateRequestId} status to failed due to issuance error`);
        } catch (statusUpdateError) {
          logger.error(
            statusUpdateError,
            `Failed to update certificate request status [certificateRequestId=${certificateRequestId}]`
          );
        }
      }

      // For ACM's 30-attempt queue, wrap non-retryable errors so BullMQ stops retrying immediately.
      // Other CAs keep default retry behavior (3 attempts is short enough that running through them is fine).
      if (data.caType === CaType.AWS_ACM_PUBLIC_CA || isAcmeTerminal || error instanceof CaOrderOutcomeUnknownError) {
        const message = error instanceof Error ? error.message : String(error);
        const wrapped = new UnrecoverableError(message);
        (wrapped as Error).cause = error;
        throw wrapped;
      }

      throw error;
    }
  };

  queueService.start(QueueName.CertificateIssuance, async (job, token, signal) => {
    const work = (async () => {
      try {
        await processCertificateIssuanceJobs(job.data, signal, job.attemptsMade ?? 0, job, token);
      } catch (error) {
        // AcmPendingError is rethrown on every retry so BullMQ keeps polling; the in-handler
        // FAILED-update branch never runs for it. On the final attempt we still need to flip the request
        // row to FAILED ourselves — BullMQ will move the job to the failed state but has no hook to
        // update our DB, and no queue-level "failed" listener is wired for CertificateIssuance.
        if (error instanceof AcmPendingError) {
          const attemptsMade = job.attemptsMade ?? 0;
          const maxAttempts = job.opts?.attempts ?? 1;
          const isFinalAttempt = attemptsMade + 1 >= maxAttempts;
          const { certificateRequestId, certificateId, caId } = job.data;
          if (isFinalAttempt && certificateRequestId && certificateRequestService) {
            const finalMessage = `AWS ACM didn't finish after ${maxAttempts} attempts. Last status: ${error.pendingStatus}`;
            try {
              await certificateRequestService.updateCertificateRequestStatus({
                certificateRequestId,
                status: CertificateRequestStatus.FAILED,
                operation: job.data.isRenewal ? CertificateIssuanceOperation.RENEW : CertificateIssuanceOperation.ORDER,
                originalCertificateId: job.data.originalCertificateId,
                error: new AcmTerminalError(finalMessage),
                errorMessage: finalMessage
              });
              logger.info(
                `Marked certificate request FAILED after exhausted ACM validation retries [certificateRequestId=${certificateRequestId}] [certificateId=${certificateId}] [caId=${caId}]`
              );
            } catch (updateError) {
              logger.error(
                updateError,
                `Failed to mark certificate request FAILED after exhausted ACM retries [certificateRequestId=${certificateRequestId}]`
              );
            }
          }
        }
        throw error;
      }
    })();

    if (!signal) {
      await work;
      return;
    }

    if (signal.aborted) {
      // Someone called cancelActiveJob before we even started racing. Detach the orphan
      // and surface the cancellation as a non-retryable failure so BullMQ frees the worker.
      work.catch((err) => logger.warn(err, `Orphaned cert issuance after cancel [jobId=${job.id}]`));
      throw new UnrecoverableError(`Cancelled: ${(signal.reason as string | undefined) ?? "cancelled"}`);
    }

    let onAbort: (() => void) | undefined;
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(new Error(`Cancelled: ${(signal.reason as string | undefined) ?? "cancelled"}`));
      signal.addEventListener("abort", onAbort, { once: true });
    });

    try {
      await Promise.race([work, aborted]);
    } catch (error) {
      if (error instanceof DelayedError) throw error;
      if (signal.aborted) {
        work.catch((err) => logger.warn(err, `Orphaned cert issuance after cancel [jobId=${job.id}]`));
        throw new UnrecoverableError(error instanceof Error ? error.message : String(error));
      }
      throw error;
    } finally {
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
  });

  return {
    queueCertificateIssuance,
    processCertificateIssuanceJobs,
    acmeFns,
    azureAdCsFns,
    adcsFns,
    awsPcaFns,
    awsAcmPublicCaFns,
    digicertFns,
    venafiTppFns
  };
};
