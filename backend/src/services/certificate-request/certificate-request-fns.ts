import { Knex } from "knex";

import { TCertificateRequests } from "@app/db/schemas";
import { TApprovalLifecycleService } from "@app/domains/platform/approvals/ce/module";
import { EventType, TAuditLogServiceFactory } from "@app/ee/services/audit-log/audit-log-types";
import { ActorType } from "@app/lib/auth/actor-types";
import { InternalServerError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";
import { TCertificateDALFactory } from "@app/services/certificate/certificate-dal";
import { TPkiApplicationDALFactory } from "@app/services/pki-application/pki-application-dal";

import { TApprovalPolicyDALFactory } from "../approval-policy/approval-policy-dal";
import { ApprovalRequestStatus } from "../approval-policy/approval-policy-enums";
import { TApprovalRequestDALFactory } from "../approval-policy/approval-request-dal";
import { getApprovalRequestAuditLabel } from "../approval-policy/approval-request-fns";
import { getRenewedCertificateId } from "../approval-policy/cert-request/cert-request-policy-schemas";
import { TCertRequestRequestData } from "../approval-policy/cert-request/cert-request-policy-types";
import { TCertificateAuthorityDALFactory } from "../certificate-authority/certificate-authority-dal";
import { CaType } from "../certificate-authority/certificate-authority-enums";
import { caUsesExternalIssuanceQueue } from "../certificate-authority/certificate-authority-maps";
import { CaOperationFailureStage, CertificateIssuanceOperation } from "../certificate-common/certificate-constants";
import { extractCertificateRequestFromCSR } from "../certificate-common/certificate-csr-utils";
import { describeCaOperationFailure } from "../certificate-common/certificate-failure-fns";
import {
  recordCertificateIssuanceFailure,
  TRecordCertificateIssuanceFailureDeps
} from "../certificate-common/certificate-issuance-audit-fns";
import { TCertificateProfileDALFactory } from "../certificate-profile/certificate-profile-dal";
import { EnrollmentType } from "../certificate-profile/certificate-profile-types";
import { TCertificateRequestDALFactory } from "./certificate-request-dal";
import { CertificateRequestStatus } from "./certificate-request-types";

type TCertificateRequestBookkeepingDAL = Pick<
  TCertificateRequestDALFactory,
  "attachCertificate" | "transitionFromPending"
>;

export const attachCertificateToPendingRequest = async (
  certificateRequestDAL: TCertificateRequestBookkeepingDAL,
  {
    certificateRequestId,
    certificateId,
    projectId,
    operation
  }: {
    certificateRequestId: string;
    certificateId: string;
    projectId: string;
    operation: CertificateIssuanceOperation;
  },
  tx: Knex
) => {
  const attachedRequest = await certificateRequestDAL.attachCertificate(certificateRequestId, certificateId, tx);
  if (!attachedRequest) {
    logger.error(
      { certificateRequestId, projectId, operation },
      `Certificate request left a pending status mid-operation, aborting [certificateRequestId=${certificateRequestId}]`
    );
    throw new InternalServerError({
      message: "Certificate request is no longer pending, so the operation was aborted"
    });
  }
};

export const markPendingRequestFailed = async (
  certificateRequestDAL: TCertificateRequestBookkeepingDAL,
  {
    certificateRequestId,
    error,
    fallbackMessage
  }: { certificateRequestId: string; error: unknown; fallbackMessage: string }
) => {
  try {
    await certificateRequestDAL.transitionFromPending(
      certificateRequestId,
      CertificateRequestStatus.FAILED,
      error instanceof Error ? error.message : fallbackMessage
    );
  } catch (bookkeepingErr) {
    logger.error(
      bookkeepingErr,
      `Failed to mark certificate request as failed [certificateRequestId=${certificateRequestId}]`
    );
  }
};

type TApprovalLookupDeps = {
  approvalRequestDAL: Pick<TApprovalRequestDALFactory, "findById">;
  approvalPolicyDAL: Pick<TApprovalPolicyDALFactory, "findById" | "primaryNode">;
};

export type TRecordCertificateRequestFailureDeps = Omit<
  TRecordCertificateIssuanceFailureDeps,
  "certificateAuthorityDAL"
> &
  TApprovalLookupDeps & {
    certificateAuthorityDAL: Pick<TCertificateAuthorityDALFactory, "findById" | "findByIdWithAssociatedCa">;
    certificateProfileDAL: Pick<TCertificateProfileDALFactory, "findById">;
    approvalLifecycleService: Pick<TApprovalLifecycleService, "notifyApprovedActionFailed">;
  };

const $findApprovalRequest = async (deps: TApprovalLookupDeps, approvalRequestId?: string | null) => {
  if (!approvalRequestId) return undefined;
  // A background job can fail an approved request moments after the approval commits, and a replica that hasn't
  // caught up would still show it pending, so the failure notice would be skipped.
  const approvalRequest = await deps.approvalRequestDAL.findById(
    approvalRequestId,
    deps.approvalPolicyDAL.primaryNode()
  );
  if (!approvalRequest) return undefined;
  // The policy only labels audit events, so failing to read it mustn't drop the notice or the event.
  const policy = approvalRequest.policyId
    ? await deps.approvalPolicyDAL.findById(approvalRequest.policyId).catch(() => undefined)
    : undefined;
  const { requestData } = (approvalRequest.requestData as { requestData?: TCertRequestRequestData } | null) ?? {};
  return {
    approvalRequest,
    policy,
    renewal: requestData?.renewal,
    isRenewal: Boolean(requestData && getRenewedCertificateId(requestData))
  };
};

const $warnLookupFailed = (certificateRequestId: string) => (err: unknown) => {
  logger.warn(
    err,
    `Failed to look up a certificate request's details for its audit event [certificateRequestId=${certificateRequestId}]`
  );
  return undefined;
};

// Records a certificate-issuance-failed event for a request that failed outside the request that
// created it (a background job or an approval), so the actor is the platform. With `notifyApprovers`, a
// request that was approved also tells its requester and approvers, using the reason the job stored on the
// request. The approval routine passes it unset because it notifies with the error it caught. Never throws.
export const recordCertificateRequestFailure = async (
  deps: TRecordCertificateRequestFailureDeps,
  {
    certificateRequest,
    operation,
    originalCertificateId,
    error,
    failureStage = CaOperationFailureStage.Ca,
    notifyApprovers = false
  }: {
    certificateRequest: TCertificateRequests;
    operation?: CertificateIssuanceOperation;
    originalCertificateId?: string;
    error?: unknown;
    failureStage?: CaOperationFailureStage;
    notifyApprovers?: boolean;
  }
) => {
  const onLookupError = $warnLookupFailed(certificateRequest.id);
  const [profile, approval] = await Promise.all([
    certificateRequest.profileId
      ? deps.certificateProfileDAL.findById(certificateRequest.profileId).catch(onLookupError)
      : undefined,
    $findApprovalRequest(deps, certificateRequest.approvalRequestId).catch(onLookupError)
  ]);
  const ca =
    certificateRequest.caId && (!operation || (notifyApprovers && approval))
      ? await deps.certificateAuthorityDAL.findByIdWithAssociatedCa(certificateRequest.caId).catch(onLookupError)
      : undefined;

  let resolvedOperation = operation;
  if (!resolvedOperation) {
    if (ca?.externalCa?.type && caUsesExternalIssuanceQueue(ca.externalCa.type as CaType)) {
      resolvedOperation = CertificateIssuanceOperation.ORDER;
    } else {
      resolvedOperation = certificateRequest.csr
        ? CertificateIssuanceOperation.SIGN
        : CertificateIssuanceOperation.ISSUE;
    }
  }

  let commonName = certificateRequest.commonName || undefined;
  if (!commonName && certificateRequest.csr) {
    try {
      commonName = extractCertificateRequestFromCSR(certificateRequest.csr).commonName || undefined;
    } catch {
      commonName = undefined;
    }
  }

  await recordCertificateIssuanceFailure(deps, {
    auditLogInfo: { actor: { type: ActorType.PLATFORM, metadata: {} } },
    projectId: certificateRequest.projectId,
    error: error ?? new Error(certificateRequest.errorMessage || "Certificate issuance failed"),
    metadata: {
      operation: resolvedOperation,
      enrollmentType: certificateRequest.enrollmentType as EnrollmentType | null,
      certificateRequestId: certificateRequest.id,
      certificateProfileId: certificateRequest.profileId,
      profileName: profile?.slug,
      caId: certificateRequest.caId,
      commonName,
      originalCertificateId,
      applicationId: certificateRequest.applicationId,
      approvalRequestId: certificateRequest.approvalRequestId,
      ...(approval && getApprovalRequestAuditLabel(approval.approvalRequest, approval.policy))
    }
  });

  if (!notifyApprovers || approval?.approvalRequest.status !== ApprovalRequestStatus.Approved) return;
  await deps.approvalLifecycleService.notifyApprovedActionFailed(
    { id: approval.approvalRequest.id, type: approval.approvalRequest.type },
    describeCaOperationFailure({
      action: approval.isRenewal ? "Renewing the certificate" : "Issuing the certificate",
      stage: failureStage,
      ca,
      error,
      message: certificateRequest.errorMessage,
      fallback: `An unexpected error stopped the certificate from being ${approval.isRenewal ? "renewed" : "issued"}.`
    })
  );
};

export type TRecordApprovedRenewalIssuedDeps = TApprovalLookupDeps & {
  auditLogService: Pick<TAuditLogServiceFactory, "createAuditLog">;
  certificateDAL: Pick<TCertificateDALFactory, "findById" | "primaryNode">;
  certificateProfileDAL: Pick<TCertificateProfileDALFactory, "findById">;
  pkiApplicationDAL: Pick<TPkiApplicationDALFactory, "findById">;
};

// An external CA finishes an approved renewal in a background job, after the approval already recorded a
// renew-certificate event that couldn't name the new certificate yet. This records the one the CA issued,
// linked to the approval request. Never throws, since the certificate is already attached.
export const recordApprovedRenewalIssued = async (
  deps: TRecordApprovedRenewalIssuedDeps,
  { certificateRequest, certificateId }: { certificateRequest: TCertificateRequests; certificateId: string }
) => {
  try {
    const approval = await $findApprovalRequest(deps, certificateRequest.approvalRequestId);
    if (!approval?.renewal) return;

    // These only label the event, so a failed read leaves those labels out rather than losing the event. The CA
    // module inserted the certificate just before attaching it, so it's read from the primary.
    const onLookupError = $warnLookupFailed(certificateRequest.id);
    const [certificate, profile, application] = await Promise.all([
      deps.certificateDAL.findById(certificateId, deps.certificateDAL.primaryNode()).catch(onLookupError),
      certificateRequest.profileId
        ? deps.certificateProfileDAL.findById(certificateRequest.profileId).catch(onLookupError)
        : undefined,
      certificateRequest.applicationId
        ? deps.pkiApplicationDAL.findById(certificateRequest.applicationId).catch(onLookupError)
        : undefined
    ]);
    await deps.auditLogService.createAuditLog({
      projectId: certificateRequest.projectId,
      actor: { type: ActorType.PLATFORM, metadata: {} },
      event: {
        type: EventType.RENEW_CERTIFICATE,
        metadata: {
          originalCertificateId: certificate?.renewedFromCertificateId ?? approval.renewal.certificateId,
          newCertificateId: certificateId,
          serialNumber: certificate?.serialNumber,
          certificateRequestId: certificateRequest.id,
          profileName: profile?.slug ?? "",
          commonName: certificateRequest.commonName || certificate?.commonName || "",
          applicationId: certificateRequest.applicationId,
          applicationName: application?.name,
          renewalKeySource: approval.renewal.renewalKeySource,
          externalConfiguration: approval.renewal.externalConfiguration,
          // The approval's own renew-certificate event, with the same certificateRequestId, lists what changed.
          changedAttributes: [],
          status: CertificateRequestStatus.ISSUED,
          ...getApprovalRequestAuditLabel(approval.approvalRequest, approval.policy)
        }
      }
    });
  } catch (error) {
    logger.error(
      error,
      `Failed to record an approved renewal the CA issued [certificateRequestId=${certificateRequest.id}] [certificateId=${certificateId}]`
    );
  }
};

// Only the attach that gives the request its certificate records the renewal, so a retried or concurrent attach
// can't record it twice. A request that already has a certificate keeps it: a concurrent run that fetched its own
// copy from the CA mustn't repoint the request away from the certificate its renew event names.
export const attachIssuedCertificate = async (
  deps: TRecordApprovedRenewalIssuedDeps & {
    certificateRequestDAL: Pick<TCertificateRequestDALFactory, "attachCertificateIfUnlinked" | "findById">;
  },
  { certificateRequestId, certificateId }: { certificateRequestId: string; certificateId: string }
) => {
  const attached = await deps.certificateRequestDAL.attachCertificateIfUnlinked(certificateRequestId, certificateId);
  if (!attached) {
    const current = await deps.certificateRequestDAL.findById(certificateRequestId);
    return current?.certificateId === certificateId ? current : null;
  }
  await recordApprovedRenewalIssued(deps, { certificateRequest: attached, certificateId });
  return attached;
};
