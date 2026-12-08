import { TCertificateRequests } from "@app/db/schemas";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { logger } from "@app/lib/logger";
import { TAppConnectionDALFactory } from "@app/services/app-connection/app-connection-dal";
import { AppConnection } from "@app/services/app-connection/app-connection-enums";
import { decryptAppConnectionCredentials } from "@app/services/app-connection/app-connection-fns";
import { getDigiCertApiBaseUrl } from "@app/services/app-connection/digicert/digicert-connection-fns";
import { TDigiCertConnection } from "@app/services/app-connection/digicert/digicert-connection-types";
import { EnrollmentType } from "@app/services/certificate-profile/certificate-profile-types";
import {
  getIssuanceAlertEvent,
  TCertificateAlertEventEmitter
} from "@app/services/certificate/certificate-alert-events";
import { TProjectDALFactory } from "@app/services/project/project-dal";
import { TTelemetryServiceFactory } from "@app/services/telemetry/telemetry-service";

import { CertificateIssuanceOperation, CertificateRequestStatus } from "../../certificate-common/certificate-constants";
import { reportCertificateIssued } from "../../certificate-common/certificate-telemetry-fns";
import { TCertificateRequestDALFactory } from "../../certificate-request/certificate-request-dal";
import { TUpdateCertificateRequestStatusDTO } from "../../certificate-request/certificate-request-types";
import { TCertificateSyncDALFactory } from "../../certificate-sync/certificate-sync-dal";
import { TPkiAlertV2QueueServiceFactory } from "../../pki-alert-v2/pki-alert-v2-queue";
import { PkiAlertEventType } from "../../pki-alert-v2/pki-alert-v2-types";
import { TPkiSyncDALFactory } from "../../pki-sync/pki-sync-dal";
import { TPkiSyncQueueFactory } from "../../pki-sync/pki-sync-queue";
import { queueCertificateFilterReconcile, syncRenewedCertificate } from "../../pki-sync/pki-sync-utils";
import { TCertificateAuthorityDALFactory } from "../certificate-authority-dal";
import { createDigiCertApiClient, TDigiCertApiClient } from "./digicert-api-client";
import {
  DIGICERT_FINAL_ISSUED_STATUSES,
  DigiCertOrderStatus,
  DigiCertProcessorOutcome
} from "./digicert-certificate-authority-enums";
import {
  castDbEntryToDigiCertCertificateAuthority,
  TDigiCertCertificateAuthorityFns
} from "./digicert-certificate-authority-fns";
import { DigiCertCertificateRequestMetadataSchema } from "./digicert-certificate-authority-schemas";
import { appendDomainValidationFailures, DOMAIN_VALIDATION_FAILURES_PREFIX } from "./digicert-domain-validation";

export type TDigiCertCertificateRequestServiceDep = {
  updateCertificateRequestStatus: (args: TUpdateCertificateRequestStatusDTO) => Promise<unknown>;
  recordApprovedRenewalIssued: (args: {
    certificateRequest: TCertificateRequests;
    certificateId: string;
  }) => Promise<unknown>;
};

export const DIGICERT_VALIDATION_TIMEOUT_MS = 24 * 60 * 60 * 1000;

export type TDigiCertOrderMetadata = {
  digicert: {
    orderId: number;
    certificateId?: number;
    productNameId: string;
    organizationId: number;
    orderPlacedAt: string;
    lastCheckedAt?: string;
    lastCheckStatus?: string;
    isRenewal?: boolean;
    originalCertificateId?: string;
    previousCertificateId?: number;
    domainValidationFailures?: string[];
  };
};

export type TProcessDigiCertRequestDeps = {
  certificateAuthorityDAL: Pick<TCertificateAuthorityDALFactory, "findByIdWithAssociatedCa">;
  appConnectionDAL: Pick<TAppConnectionDALFactory, "findById">;
  kmsDataKeyService: TKmsDataKeyService;
  certificateRequestDAL: Pick<
    TCertificateRequestDALFactory,
    "updateById" | "setPendingMessage" | "attachCertificateIfUnlinked"
  >;
  certificateRequestService: TDigiCertCertificateRequestServiceDep;
  digicertFns: Pick<TDigiCertCertificateAuthorityFns, "fetchAndAttachIssuedCertificate" | "cancelReissue">;
  projectDAL: Pick<TProjectDALFactory, "findById">;
  telemetryService: Pick<TTelemetryServiceFactory, "sendPostHogEvents">;
  pkiAlertV2Queue?: Pick<TPkiAlertV2QueueServiceFactory, "queueCertificateEvent">;
  certificateAlertEventEmitter: Pick<TCertificateAlertEventEmitter, "notify">;
  certificateSyncDAL: Pick<TCertificateSyncDALFactory, "findPkiSyncIdsByCertificateId" | "primaryNode">;
  pkiSyncDAL: Pick<TPkiSyncDALFactory, "find">;
  pkiSyncQueue: Pick<TPkiSyncQueueFactory, "queuePkiSyncSyncCertificatesById" | "queuePkiSyncLinkMatchingCertificates">;
};

export type TProcessDigiCertRequestResult =
  | { status: CertificateRequestStatus.ISSUED; certificateId: string; orderStatus: string }
  | { status: CertificateRequestStatus.FAILED; orderStatus: string; reason: string }
  | { status: CertificateRequestStatus.PENDING_VALIDATION; orderStatus: string }
  | { status: DigiCertProcessorOutcome.Skipped; reason: string };

const getOrCreateClient = async (
  request: TCertificateRequests,
  deps: Pick<TProcessDigiCertRequestDeps, "certificateAuthorityDAL" | "appConnectionDAL" | "kmsDataKeyService">,
  clientCache?: Map<string, TDigiCertApiClient>
): Promise<TDigiCertApiClient> => {
  if (!request.caId) {
    throw new Error(`certificate request is missing caId [certificateRequestId=${request.id}]`);
  }
  const cached = clientCache?.get(request.caId);
  if (cached) return cached;

  const ca = await deps.certificateAuthorityDAL.findByIdWithAssociatedCa(request.caId);
  const digicertCa = castDbEntryToDigiCertCertificateAuthority(ca);
  const appConnection = await deps.appConnectionDAL.findById(digicertCa.configuration.appConnectionId);
  if (!appConnection || appConnection.app !== AppConnection.DigiCert) {
    throw new Error(
      `DigiCert app connection missing or invalid [certificateRequestId=${request.id}] [caId=${request.caId}]`
    );
  }
  const credentials = (await decryptAppConnectionCredentials({
    orgId: appConnection.orgId,
    projectId: appConnection.projectId,
    encryptedCredentials: appConnection.encryptedCredentials,
    kmsDataKeyService: deps.kmsDataKeyService
  })) as TDigiCertConnection["credentials"];

  const client = createDigiCertApiClient(credentials.apiKey, getDigiCertApiBaseUrl(credentials));
  clientCache?.set(request.caId, client);
  return client;
};

export const processDigiCertPendingValidationRequest = async (
  deps: TProcessDigiCertRequestDeps,
  request: TCertificateRequests,
  clientCache?: Map<string, TDigiCertApiClient>
): Promise<TProcessDigiCertRequestResult> => {
  if (!request.caId || !request.metadata) {
    return { status: DigiCertProcessorOutcome.Skipped, reason: "missing caId or metadata" };
  }

  let rawMetadata: unknown;
  try {
    rawMetadata = JSON.parse(request.metadata);
  } catch {
    logger.warn(`DigiCert request metadata could not be parsed [certificateRequestId=${request.id}]`);
    return { status: DigiCertProcessorOutcome.Skipped, reason: "unparseable metadata" };
  }

  const parseResult = DigiCertCertificateRequestMetadataSchema.safeParse(rawMetadata);
  if (!parseResult.success) {
    logger.warn(
      { err: parseResult.error },
      `DigiCert request metadata failed schema validation [certificateRequestId=${request.id}]`
    );
    return { status: DigiCertProcessorOutcome.Skipped, reason: "metadata did not match schema" };
  }
  const parsed = parseResult.data as TDigiCertOrderMetadata;

  const age = Date.now() - new Date(parsed.digicert.orderPlacedAt).getTime();
  const client = await getOrCreateClient(request, deps, clientCache);

  const orderInfo = await client.getOrder(parsed.digicert.orderId);
  let orderStatus = orderInfo.status?.toLowerCase() ?? "unknown";
  let newCertificateId = orderInfo.certificate?.id ?? parsed.digicert.certificateId;
  let lastCheckStatus: string | undefined;

  if (orderStatus === DigiCertOrderStatus.Pending || orderStatus === DigiCertOrderStatus.ReissuePending) {
    const checkResult = await client.checkValidation(parsed.digicert.orderId);
    orderStatus = checkResult.order_status?.toLowerCase() ?? orderStatus;
    newCertificateId = checkResult.certificate_id ?? newCertificateId;
    lastCheckStatus = checkResult.dcv_status ?? orderStatus;
  }

  const isAwaitingReissue = newCertificateId === parsed.digicert.previousCertificateId;
  const isFinalisable = DIGICERT_FINAL_ISSUED_STATUSES.some((status) => status === orderStatus);
  if (isFinalisable && newCertificateId && !isAwaitingReissue) {
    let attachedRequest: TCertificateRequests | null = null;
    const {
      certificateId,
      replacedCertificateId,
      applicationId: resolvedApplicationId
    } = await deps.digicertFns.fetchAndAttachIssuedCertificate({
      caId: request.caId,
      certificateRequest: {
        id: request.id,
        profileId: request.profileId,
        commonName: request.commonName,
        altNames: (request.altNames as string | null) ?? null,
        keyUsages: request.keyUsages,
        extendedKeyUsages: request.extendedKeyUsages,
        keyAlgorithm: request.keyAlgorithm,
        signatureAlgorithm: request.signatureAlgorithm
      },
      digicertCertificateId: newCertificateId,
      digicertOrderId: parsed.digicert.orderId,
      encryptedPrivateKey: request.encryptedPrivateKey ?? undefined,
      isRenewal: parsed.digicert.isRenewal,
      originalCertificateId: parsed.digicert.originalCertificateId,
      applicationId: request.applicationId,
      onAttachCertificate: async (certId, tx) => {
        attachedRequest = await deps.certificateRequestDAL.attachCertificateIfUnlinked(request.id, certId, tx);
        return Boolean(attachedRequest);
      }
    });

    if (!certificateId) {
      logger.info(
        `Skipping DigiCert attachment — request is no longer pending validation [certificateRequestId=${request.id}]`
      );
      return { status: DigiCertProcessorOutcome.Skipped, reason: "request is no longer pending validation" };
    }

    if (attachedRequest) {
      await deps.certificateRequestService.recordApprovedRenewalIssued({
        certificateRequest: attachedRequest,
        certificateId
      });
    }
    logger.info(
      `DigiCert order issued, attached certificate [certificateRequestId=${request.id}] [certificateId=${certificateId}]`
    );

    const effectiveApplicationId = resolvedApplicationId ?? request.applicationId;

    if (effectiveApplicationId) {
      await queueCertificateFilterReconcile(certificateId, effectiveApplicationId, deps.pkiSyncQueue);
    }

    if (replacedCertificateId) {
      await syncRenewedCertificate(
        {
          renewedCertificateId: certificateId,
          replacedCertificateId,
          applicationId: effectiveApplicationId
        },
        {
          certificateSyncDAL: deps.certificateSyncDAL,
          pkiSyncDAL: deps.pkiSyncDAL,
          pkiSyncQueue: deps.pkiSyncQueue
        }
      );
    }

    await reportCertificateIssued({
      telemetryService: deps.telemetryService,
      projectDAL: deps.projectDAL,
      projectId: request.projectId,
      profileId: request.profileId,
      applicationId: effectiveApplicationId,
      enrollmentType: EnrollmentType.API,
      operation: parsed.digicert.isRenewal ? CertificateIssuanceOperation.RENEW : CertificateIssuanceOperation.ORDER
    });

    try {
      await deps.pkiAlertV2Queue?.queueCertificateEvent({
        certificateId,
        projectId: request.projectId,
        eventType: parsed.digicert.isRenewal ? PkiAlertEventType.RENEWAL : PkiAlertEventType.ISSUANCE,
        applicationId: effectiveApplicationId
      });
    } catch (error) {
      logger.warn(
        error,
        `Failed to queue PKI alert event [certificateRequestId=${request.id}] [certificateId=${certificateId}]`
      );
    }

    await deps.certificateAlertEventEmitter.notify({
      certificateId,
      projectId: request.projectId,
      eventType: getIssuanceAlertEvent(parsed.digicert.isRenewal),
      applicationId: effectiveApplicationId
    });

    return { status: CertificateRequestStatus.ISSUED, certificateId, orderStatus };
  }

  if (
    orderStatus === DigiCertOrderStatus.Rejected ||
    orderStatus === DigiCertOrderStatus.Canceled ||
    orderStatus === DigiCertOrderStatus.Expired ||
    orderStatus === DigiCertOrderStatus.Revoked
  ) {
    await deps.certificateRequestService.updateCertificateRequestStatus({
      certificateRequestId: request.id,
      status: CertificateRequestStatus.FAILED,
      operation: parsed.digicert.isRenewal ? CertificateIssuanceOperation.RENEW : CertificateIssuanceOperation.ORDER,
      originalCertificateId: parsed.digicert.originalCertificateId,
      errorMessage: appendDomainValidationFailures(
        `DigiCert order ${orderStatus}`,
        parsed.digicert.domainValidationFailures,
        DOMAIN_VALIDATION_FAILURES_PREFIX
      )
    });
    logger.info(`DigiCert order terminal state [certificateRequestId=${request.id}] [status=${orderStatus}]`);
    return {
      status: CertificateRequestStatus.FAILED,
      orderStatus,
      reason: `DigiCert order ${orderStatus}`
    };
  }

  if (age >= DIGICERT_VALIDATION_TIMEOUT_MS) {
    let errorMessage = "Validation timed out after 24h";
    if (parsed.digicert.previousCertificateId !== undefined) {
      const isReissueCanceled = await deps.digicertFns.cancelReissue({
        caId: request.caId,
        orderId: parsed.digicert.orderId
      });
      errorMessage = isReissueCanceled
        ? `DigiCert didn't finish the reissue on order ${parsed.digicert.orderId} within 24 hours, so it was canceled. Submit a new request to reissue again.`
        : `DigiCert didn't finish the reissue on order ${parsed.digicert.orderId} within 24 hours. Cancel the reissue in DigiCert CertCentral and submit a new request. Finishing it in CertCentral won't bring its certificate into Infisical.`;
    }
    await deps.certificateRequestService.updateCertificateRequestStatus({
      certificateRequestId: request.id,
      status: CertificateRequestStatus.FAILED,
      operation: parsed.digicert.isRenewal ? CertificateIssuanceOperation.RENEW : CertificateIssuanceOperation.ORDER,
      originalCertificateId: parsed.digicert.originalCertificateId,
      errorMessage: appendDomainValidationFailures(
        errorMessage,
        parsed.digicert.domainValidationFailures,
        DOMAIN_VALIDATION_FAILURES_PREFIX
      )
    });
    logger.info(`DigiCert validation timed out [certificateRequestId=${request.id}]`);
    return { status: CertificateRequestStatus.FAILED, orderStatus: "timeout", reason: "timeout" };
  }

  await deps.certificateRequestDAL.updateById(request.id, {
    metadata: JSON.stringify({
      ...parsed,
      digicert: {
        ...parsed.digicert,
        lastCheckedAt: new Date().toISOString(),
        lastCheckStatus: lastCheckStatus ?? orderStatus
      }
    })
  });

  try {
    const validationDetail = lastCheckStatus && lastCheckStatus !== orderStatus ? `, ${lastCheckStatus}` : "";
    const domainValidationFailures = parsed.digicert.domainValidationFailures ?? [];
    await deps.certificateRequestDAL.setPendingMessage(
      request.id,
      [
        `DigiCert is processing the request — order #${parsed.digicert.orderId} (status: ${orderStatus}${validationDetail})`,
        ...(domainValidationFailures.length
          ? [`${DOMAIN_VALIDATION_FAILURES_PREFIX} ${domainValidationFailures.join(". ")}`]
          : [])
      ].join(". ")
    );
  } catch (error) {
    logger.warn(error, `Failed to update DigiCert pendingMessage [certificateRequestId=${request.id}]`);
  }

  return { status: CertificateRequestStatus.PENDING_VALIDATION, orderStatus };
};
