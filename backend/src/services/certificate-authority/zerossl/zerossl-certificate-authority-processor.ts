import { TCertificateRequests } from "@app/db/schemas";
import {
  TConnectionAccessService,
  ZEROSSL_ERROR_CODES,
  ZeroSslApiError
} from "@app/domains/platform/app-connections/ce/module";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { logger } from "@app/lib/logger";
import {
  CertificateIssuanceOperation,
  CertificateRequestStatus
} from "@app/services/certificate-common/certificate-constants";
import { reportCertificateIssued } from "@app/services/certificate-common/certificate-telemetry-fns";
import { EnrollmentType } from "@app/services/certificate-profile/certificate-profile-types";
import { TCertificateRequestDALFactory } from "@app/services/certificate-request/certificate-request-dal";
import {
  recordApprovedRenewalIssued,
  TRecordApprovedRenewalIssuedDeps
} from "@app/services/certificate-request/certificate-request-fns";
import { TUpdateCertificateRequestStatusDTO } from "@app/services/certificate-request/certificate-request-types";
import {
  getIssuanceAlertEvent,
  TCertificateAlertEventEmitter
} from "@app/services/certificate/certificate-alert-events";
import { TPkiAlertV2QueueServiceFactory } from "@app/services/pki-alert-v2/pki-alert-v2-queue";
import { PkiAlertEventType } from "@app/services/pki-alert-v2/pki-alert-v2-types";
import { TProjectDALFactory } from "@app/services/project/project-dal";
import { TResourceMetadataDALFactory } from "@app/services/resource-metadata/resource-metadata-dal";
import { TTelemetryServiceFactory } from "@app/services/telemetry/telemetry-service";

import {
  applyAsyncIssuedCertificateSettings,
  TAsyncIssuedCertificateSettingsDeps
} from "../async-issued-certificate-fns";
import { TCertificateAuthorityDALFactory } from "../certificate-authority-dal";
import { TZeroSslApiClient } from "./zerossl-api-client";
import {
  ZEROSSL_DCV_SETUP_GRACE_MS,
  ZEROSSL_TERMINAL_FAILURE_STATUSES,
  ZEROSSL_ISSUANCE_GRACE_MS,
  ZEROSSL_VALIDATION_TIMEOUT_MS,
  ZeroSslCancelOutcome,
  ZeroSslCertificateStatus,
  ZeroSslProcessorOutcome
} from "./zerossl-certificate-authority-enums";
import { getZeroSslClientForCa, TZeroSslCertificateAuthorityFns } from "./zerossl-certificate-authority-fns";
import { ZeroSslCertificateRequestMetadataSchema } from "./zerossl-certificate-authority-schemas";
import { TZeroSslCertificateRequestMetadata, TZeroSslCertificateResponse } from "./zerossl-certificate-authority-types";

export type TZeroSslCertificateRequestServiceDep = {
  updateCertificateRequestStatus: (args: TUpdateCertificateRequestStatusDTO) => Promise<unknown>;
};

export type TProcessZeroSslRequestDeps = {
  certificateAuthorityDAL: Pick<TCertificateAuthorityDALFactory, "findByIdWithAssociatedCa">;
  connectionAccessService: Pick<TConnectionAccessService, "findById" | "saveRefreshedCredentials">;
  kmsDataKeyService: TKmsDataKeyService;
  certificateRequestDAL: Pick<
    TCertificateRequestDALFactory,
    "findByIdForUpdate" | "attachCertificateIfUnlinked" | "updateMetadataIfPending" | "setPendingMessage"
  >;
  resourceMetadataDAL: Pick<TResourceMetadataDALFactory, "find" | "insertMany">;
  certificateRequestService: TZeroSslCertificateRequestServiceDep;
  approvedRenewalAuditDeps: TRecordApprovedRenewalIssuedDeps;
  zerosslFns: Pick<
    TZeroSslCertificateAuthorityFns,
    "persistAndAttachIssuedCertificate" | "cancelOrderBestEffort" | "cleanupDcvRecords" | "ensureDcvRecords"
  >;
  projectDAL: Pick<TProjectDALFactory, "findById">;
  telemetryService: Pick<TTelemetryServiceFactory, "sendPostHogEvents">;
  pkiAlertV2Queue?: Pick<TPkiAlertV2QueueServiceFactory, "queueCertificateEvent">;
  certificateAlertEventEmitter: Pick<TCertificateAlertEventEmitter, "notify">;
  asyncIssuedCertificateDeps: TAsyncIssuedCertificateSettingsDeps;
};

export type TProcessZeroSslRequestResult =
  | { status: CertificateRequestStatus.ISSUED; certificateId: string; orderStatus: string }
  | { status: CertificateRequestStatus.FAILED; orderStatus: string; reason: string }
  | { status: CertificateRequestStatus.PENDING_VALIDATION; orderStatus: string }
  | { status: ZeroSslProcessorOutcome.Skipped; reason: string };

const getOrCreateClient = async (
  request: TCertificateRequests,
  deps: Pick<TProcessZeroSslRequestDeps, "certificateAuthorityDAL" | "connectionAccessService" | "kmsDataKeyService">,
  clientCache?: Map<string, TZeroSslApiClient>
): Promise<TZeroSslApiClient> => {
  if (!request.caId) {
    throw new Error(`Certificate request is missing caId [certificateRequestId=${request.id}]`);
  }
  const cached = clientCache?.get(request.caId);
  if (cached) return cached;

  const { client } = await getZeroSslClientForCa({
    caId: request.caId,
    certificateAuthorityDAL: deps.certificateAuthorityDAL,
    connectionAccessService: deps.connectionAccessService,
    kmsDataKeyService: deps.kmsDataKeyService
  });
  clientCache?.set(request.caId, client);
  return client;
};

export const processZeroSslPendingValidationRequest = async (
  deps: TProcessZeroSslRequestDeps,
  request: TCertificateRequests,
  clientCache?: Map<string, TZeroSslApiClient>
): Promise<TProcessZeroSslRequestResult> => {
  if (!request.caId || !request.metadata) {
    return { status: ZeroSslProcessorOutcome.Skipped, reason: "missing caId or metadata" };
  }
  const { caId } = request;

  let rawMetadata: unknown;
  try {
    rawMetadata = JSON.parse(request.metadata);
  } catch {
    logger.warn(`ZeroSSL request metadata could not be parsed [certificateRequestId=${request.id}]`);
    return { status: ZeroSslProcessorOutcome.Skipped, reason: "unparseable metadata" };
  }

  const parseResult = ZeroSslCertificateRequestMetadataSchema.safeParse(rawMetadata);
  if (!parseResult.success) {
    logger.warn(`ZeroSSL request metadata failed schema validation [certificateRequestId=${request.id}]`);
    return { status: ZeroSslProcessorOutcome.Skipped, reason: "metadata did not match schema" };
  }
  const parsed: TZeroSslCertificateRequestMetadata = parseResult.data;
  const {
    certificateId: zerosslCertificateId,
    validityDays,
    orderPlacedAt,
    isRenewal,
    originalCertificateId,
    dcvRecords,
    challengeTriggered
  } = parsed.zerossl;

  const age = Date.now() - new Date(orderPlacedAt).getTime();

  const attachIssuedCertificate = async (orderStatus: string): Promise<TProcessZeroSslRequestResult> => {
    const persisted = await deps.zerosslFns.persistAndAttachIssuedCertificate({
      caId,
      certificateRequest: {
        id: request.id,
        profileId: request.profileId,
        keyAlgorithm: request.keyAlgorithm,
        signatureAlgorithm: request.signatureAlgorithm
      },
      zerosslCertificateId,
      validityDays,
      encryptedPrivateKey: request.encryptedPrivateKey ?? undefined,
      isRenewal,
      originalCertificateId,
      applicationId: request.applicationId,
      certificateRequestDAL: deps.certificateRequestDAL,
      resourceMetadataDAL: deps.resourceMetadataDAL
    });

    if (!persisted.attached) {
      logger.info(
        `ZeroSSL certificate request was already settled concurrently, skipping duplicate attach [certificateRequestId=${request.id}]`
      );
      return { status: ZeroSslProcessorOutcome.Skipped, reason: "request no longer pending validation" };
    }

    const { certificateId, certificateRequest: attachedRequest } = persisted;
    logger.info(
      `ZeroSSL certificate issued and attached [certificateRequestId=${request.id}] [certificateId=${certificateId}]`
    );

    await recordApprovedRenewalIssued(deps.approvedRenewalAuditDeps, {
      certificateRequest: attachedRequest,
      certificateId
    });

    const scopedApplicationId = await applyAsyncIssuedCertificateSettings(deps.asyncIssuedCertificateDeps, {
      issuedCertificateId: certificateId,
      applicationId: request.applicationId,
      isRenewal,
      originalCertificateId,
      profileId: request.profileId,
      certificateRequestId: request.id
    });

    await reportCertificateIssued({
      telemetryService: deps.telemetryService,
      projectDAL: deps.projectDAL,
      projectId: request.projectId,
      profileId: request.profileId,
      applicationId: scopedApplicationId,
      enrollmentType: EnrollmentType.API,
      operation: isRenewal ? CertificateIssuanceOperation.RENEW : CertificateIssuanceOperation.ORDER
    });

    try {
      await deps.pkiAlertV2Queue?.queueCertificateEvent({
        certificateId,
        projectId: request.projectId,
        eventType: isRenewal ? PkiAlertEventType.RENEWAL : PkiAlertEventType.ISSUANCE,
        applicationId: scopedApplicationId
      });
    } catch (error) {
      logger.warn(
        `Failed to queue PKI alert event [certificateRequestId=${request.id}] [certificateId=${certificateId}]: ${error instanceof Error ? error.message : String(error)}`
      );
    }

    await deps.certificateAlertEventEmitter.notify({
      certificateId,
      projectId: request.projectId,
      eventType: getIssuanceAlertEvent(isRenewal),
      applicationId: scopedApplicationId
    });

    await deps.zerosslFns.cleanupDcvRecords(dcvRecords);

    return { status: CertificateRequestStatus.ISSUED, certificateId, orderStatus };
  };

  const markTimedOut = async (): Promise<TProcessZeroSslRequestResult> => {
    const cancelResult = await deps.zerosslFns.cancelOrderBestEffort({
      caId,
      certificateId: zerosslCertificateId
    });

    if (cancelResult.outcome === ZeroSslCancelOutcome.AlreadyIssued) {
      return attachIssuedCertificate(ZeroSslCertificateStatus.Issued);
    }

    const isCancelTransient =
      cancelResult.outcome === ZeroSslCancelOutcome.Retryable || cancelResult.outcome === ZeroSslCancelOutcome.Error;
    if (
      (cancelResult.outcome === ZeroSslCancelOutcome.BeingIssued || isCancelTransient) &&
      age < ZEROSSL_VALIDATION_TIMEOUT_MS + ZEROSSL_ISSUANCE_GRACE_MS
    ) {
      try {
        await deps.certificateRequestDAL.setPendingMessage(
          request.id,
          isCancelTransient
            ? `ZeroSSL validation timed out after 24 hours, but certificate ${zerosslCertificateId} couldn't be cancelled because ZeroSSL didn't respond. Retrying.`
            : `ZeroSSL is currently issuing certificate ${zerosslCertificateId}. Waiting for issuance to complete.`
        );
      } catch (error) {
        logger.warn(
          `Failed to update ZeroSSL pendingMessage after the 24h timeout [certificateRequestId=${request.id}]: ${error instanceof Error ? error.message : String(error)}`
        );
      }
      return {
        status: CertificateRequestStatus.PENDING_VALIDATION,
        orderStatus: ZeroSslCertificateStatus.PendingValidation
      };
    }

    let errorMessage: string;
    if (cancelResult.cancelled) {
      errorMessage = `ZeroSSL validation timed out after 24 hours and certificate ${zerosslCertificateId} was cancelled. Submit a new request after setting up domain validation.`;
    } else if (cancelResult.outcome === ZeroSslCancelOutcome.BeingIssued) {
      errorMessage = `ZeroSSL validated certificate ${zerosslCertificateId} but did not issue it within 25 hours, and it can't be cancelled. Check the certificate in ZeroSSL, revoke it there if it is issued later, and submit a new request.`;
    } else {
      errorMessage = `ZeroSSL validation timed out after 24 hours. Cancel certificate ${zerosslCertificateId} in ZeroSSL and submit a new request.`;
    }

    await deps.certificateRequestService.updateCertificateRequestStatus({
      certificateRequestId: request.id,
      status: CertificateRequestStatus.FAILED,
      operation: isRenewal ? CertificateIssuanceOperation.RENEW : CertificateIssuanceOperation.ORDER,
      originalCertificateId,
      errorMessage
    });
    await deps.zerosslFns.cleanupDcvRecords(dcvRecords);
    logger.info(
      `ZeroSSL validation timed out [certificateRequestId=${request.id}] [cancelledUpstream=${cancelResult.cancelled}] [outcome=${cancelResult.outcome}]`
    );
    return { status: CertificateRequestStatus.FAILED, orderStatus: "timeout", reason: "timeout" };
  };

  let client: TZeroSslApiClient;
  let certificateInfo: TZeroSslCertificateResponse;
  try {
    client = await getOrCreateClient(request, deps, clientCache);
    certificateInfo = await client.getCertificate(zerosslCertificateId);
  } catch (error) {
    if (error instanceof ZeroSslApiError && error.code === ZEROSSL_ERROR_CODES.CERTIFICATE_NOT_FOUND) {
      const reason = `ZeroSSL certificate ${zerosslCertificateId} was not found in ZeroSSL. Submit a new request.`;
      await deps.certificateRequestService.updateCertificateRequestStatus({
        certificateRequestId: request.id,
        status: CertificateRequestStatus.FAILED,
        operation: isRenewal ? CertificateIssuanceOperation.RENEW : CertificateIssuanceOperation.ORDER,
        originalCertificateId,
        errorMessage: reason
      });
      await deps.zerosslFns.cleanupDcvRecords(dcvRecords);
      logger.info(
        `ZeroSSL certificate not found upstream, marking request failed [certificateRequestId=${request.id}] [zerosslCertificateId=${zerosslCertificateId}]`
      );
      return { status: CertificateRequestStatus.FAILED, orderStatus: "not_found", reason };
    }
    if (age >= ZEROSSL_VALIDATION_TIMEOUT_MS) {
      logger.warn(
        `ZeroSSL status check failed past 24h timeout, timing out request [certificateRequestId=${request.id}] [zerosslCertificateId=${zerosslCertificateId}]: ${error instanceof Error ? error.message : String(error)}`
      );
      return markTimedOut();
    }
    throw error;
  }

  let orderStatus = certificateInfo.status.toLowerCase();
  let nextChallengeTriggered = challengeTriggered;

  const isDcvSetupInterrupted = challengeTriggered === undefined && age >= ZEROSSL_DCV_SETUP_GRACE_MS;

  if (
    orderStatus === ZeroSslCertificateStatus.Draft &&
    dcvRecords?.length &&
    (nextChallengeTriggered === false || isDcvSetupInterrupted)
  ) {
    try {
      if (isDcvSetupInterrupted) {
        await deps.zerosslFns.ensureDcvRecords(dcvRecords);
        nextChallengeTriggered = false;
        const stillPending = await deps.certificateRequestDAL.updateMetadataIfPending(
          request.id,
          JSON.stringify({ ...parsed, zerossl: { ...parsed.zerossl, challengeTriggered: false } })
        );
        if (!stillPending) {
          await deps.zerosslFns.cleanupDcvRecords(dcvRecords);
          logger.info(
            `ZeroSSL request left pending validation while its DNS CNAME records were rewritten, removed them [certificateRequestId=${request.id}]`
          );
          return { status: ZeroSslProcessorOutcome.Skipped, reason: "request no longer pending" };
        }
      }
      const triggered = await client.verifyDomains(zerosslCertificateId);
      certificateInfo = triggered;
      orderStatus = triggered.status.toLowerCase();
      nextChallengeTriggered = true;
    } catch (verifyError) {
      logger.warn(
        `ZeroSSL automatic CNAME validation retry did not succeed yet [certificateRequestId=${request.id}] [zerosslCertificateId=${zerosslCertificateId}]: ${verifyError instanceof Error ? verifyError.message : String(verifyError)}`
      );
    }
  }

  if (orderStatus === ZeroSslCertificateStatus.Issued) {
    try {
      return await attachIssuedCertificate(orderStatus);
    } catch (attachError) {
      if (age < ZEROSSL_VALIDATION_TIMEOUT_MS + ZEROSSL_ISSUANCE_GRACE_MS) throw attachError;
      logger.error(
        attachError,
        `ZeroSSL issued the certificate but it could not be stored before the deadline, failing the request [certificateRequestId=${request.id}] [zerosslCertificateId=${zerosslCertificateId}]`
      );
      const reason = request.encryptedPrivateKey
        ? `ZeroSSL issued certificate ${zerosslCertificateId}, but Infisical couldn't download and store it within 25 hours. Revoke it in ZeroSSL and request a new certificate.`
        : `ZeroSSL issued certificate ${zerosslCertificateId}, but Infisical couldn't download and store it within 25 hours. Download it from your ZeroSSL account, or request a new certificate.`;
      await deps.certificateRequestService.updateCertificateRequestStatus({
        certificateRequestId: request.id,
        status: CertificateRequestStatus.FAILED,
        operation: isRenewal ? CertificateIssuanceOperation.RENEW : CertificateIssuanceOperation.ORDER,
        originalCertificateId,
        errorMessage: reason
      });
      await deps.zerosslFns.cleanupDcvRecords(dcvRecords);
      return { status: CertificateRequestStatus.FAILED, orderStatus, reason };
    }
  }

  if (ZEROSSL_TERMINAL_FAILURE_STATUSES.some((status) => status === orderStatus)) {
    const reason = `ZeroSSL certificate ${zerosslCertificateId} is in status "${orderStatus}"`;
    await deps.certificateRequestService.updateCertificateRequestStatus({
      certificateRequestId: request.id,
      status: CertificateRequestStatus.FAILED,
      operation: isRenewal ? CertificateIssuanceOperation.RENEW : CertificateIssuanceOperation.ORDER,
      originalCertificateId,
      errorMessage: reason
    });
    await deps.zerosslFns.cleanupDcvRecords(dcvRecords);
    logger.info(`ZeroSSL certificate terminal state [certificateRequestId=${request.id}] [status=${orderStatus}]`);
    return {
      status: CertificateRequestStatus.FAILED,
      orderStatus,
      reason
    };
  }

  if (age >= ZEROSSL_VALIDATION_TIMEOUT_MS) {
    return markTimedOut();
  }

  await deps.certificateRequestDAL.updateMetadataIfPending(
    request.id,
    JSON.stringify({
      ...parsed,
      zerossl: {
        ...parsed.zerossl,
        ...(nextChallengeTriggered !== undefined ? { challengeTriggered: nextChallengeTriggered } : {}),
        lastCheckedAt: new Date().toISOString(),
        lastCheckStatus: orderStatus
      }
    })
  );

  if (orderStatus === ZeroSslCertificateStatus.PendingValidation) {
    const pendingMessage = certificateInfo.brand_validation
      ? `ZeroSSL certificate ${zerosslCertificateId} is awaiting brand validation review in ZeroSSL.`
      : `ZeroSSL is validating and issuing certificate ${zerosslCertificateId} (status: ${orderStatus}).`;
    try {
      await deps.certificateRequestDAL.setPendingMessage(request.id, pendingMessage);
    } catch (error) {
      logger.warn(
        `Failed to update ZeroSSL pendingMessage [certificateRequestId=${request.id}]: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  return { status: CertificateRequestStatus.PENDING_VALIDATION, orderStatus };
};
