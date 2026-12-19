import { Knex } from "knex";

import { sealKnexTransaction } from "@app/domains/lib/transactions";
import {
  TApprovalPolicyService,
  TApprovalPolicyView,
  TApprovalRequestService
} from "@app/domains/platform/approvals/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import { BadRequestError } from "@app/lib/errors";
import { ms } from "@app/lib/ms";
import { TResourceLimits } from "@app/lib/resource-limits";

import { ApprovalPolicyType, CertRequestPolicyOperation } from "../approval-policy/approval-policy-enums";
import { parseCertRequestPolicyOperation } from "../approval-policy/cert-request/cert-request-policy-schemas";
import { TCertRequestPolicy, TCertRequestRequestData } from "../approval-policy/cert-request/cert-request-policy-types";
import { assertPendingCertificateRequestsLimit } from "../certificate-common/certificate-quota-fns";
import { TCertificateDALFactory } from "../certificate/certificate-dal";
import { TCertificateRequestDALFactory } from "./certificate-request-dal";

export type TCertificateRequestApprovalPolicy = TCertRequestPolicy & {
  steps: TApprovalPolicyView["steps"];
};

// The daily auto-renewal job skips a certificate on this error, since the held renewal is waiting on a decision
// rather than failing.
export class RenewalAwaitingApprovalError extends BadRequestError {
  constructor() {
    super({ message: "A renewal of this certificate is already waiting for approval." });
  }
}

// Locks the certificate first, so two renewals of it submitted at once can't both pass and each raise a request.
export const assertNoRenewalAwaitingApproval = async (
  certificateDAL: Pick<TCertificateDALFactory, "findByIdForUpdate" | "hasRenewalAwaitingApproval">,
  certificate: { certificateId: string; projectId: string },
  tx: Knex
) => {
  const lockedCertificate = await certificateDAL.findByIdForUpdate(certificate.certificateId, tx);
  if (await certificateDAL.hasRenewalAwaitingApproval(certificate, tx)) {
    throw new RenewalAwaitingApprovalError();
  }
  return lockedCertificate;
};

export const matchCertificateRequestApprovalPolicy = async (
  { approvalPolicyService }: { approvalPolicyService: Pick<TApprovalPolicyService, "matchPolicy"> },
  {
    projectId,
    profileName,
    applicationId,
    actor,
    operation = CertRequestPolicyOperation.Issuance
  }: {
    projectId: string;
    profileName: string;
    applicationId?: string | null;
    actor: ActorType;
    operation?: CertRequestPolicyOperation;
  }
): Promise<TCertificateRequestApprovalPolicy | null> => {
  const findPolicy = async (policyOperation: CertRequestPolicyOperation) =>
    (await approvalPolicyService.matchPolicy(ApprovalPolicyType.CertRequest, projectId, {
      profileName,
      operation: policyOperation,
      applicationId: applicationId ?? undefined
    })) as TCertificateRequestApprovalPolicy | null;

  let policy = await findPolicy(operation);

  if (!policy) return null;
  if (actor === ActorType.IDENTITY && policy.bypassForMachineIdentities === true) {
    // A Renewal policy's bypass can't waive what an Issuance policy covering the profile would hold, such as a
    // renewal that changes the certificate, so the caller applies the Issuance policy's own rules instead.
    if (parseCertRequestPolicyOperation(policy) !== CertRequestPolicyOperation.Renewal) return null;
    policy = await findPolicy(CertRequestPolicyOperation.Issuance);
    if (!policy || policy.bypassForMachineIdentities === true) return null;
  }

  return policy;
};

export const holdCertificateRequestForApproval = async (
  {
    certificateRequestDAL,
    approvalRequestService
  }: {
    certificateRequestDAL: Pick<TCertificateRequestDALFactory, "updateById" | "countPendingInOrgTree">;
    approvalRequestService: Pick<TApprovalRequestService, "within">;
  },
  {
    approvalPolicy,
    projectId,
    organizationId,
    createCertificateRequest,
    requestData,
    justification,
    requester,
    resourceLimits,
    tx
  }: {
    approvalPolicy: TCertificateRequestApprovalPolicy;
    projectId: string;
    organizationId: string;
    createCertificateRequest: () => Promise<{ id: string }>;
    requestData: Omit<TCertRequestRequestData, "certificateRequestId">;
    justification: string;
    requester: { actor: ActorType; actorId: string; name: string; email: string };
    resourceLimits: TResourceLimits;
    tx: Knex;
  }
) => {
  await assertPendingCertificateRequestsLimit({ resourceLimits, certificateRequestDAL, orgId: organizationId, tx });

  const certificateRequest = await createCertificateRequest();

  const { request: approvalRequest, notifyApprovers } = await approvalRequestService
    .within(sealKnexTransaction(tx))
    .createRequestFromPolicy({
      projectId,
      organizationId,
      policy: {
        id: approvalPolicy.id,
        type: approvalPolicy.type,
        scopeType: approvalPolicy.scopeType ?? null,
        scopeId: approvalPolicy.scopeId ?? null,
        steps: approvalPolicy.steps
      },
      requestData: {
        ...requestData,
        certificateRequestId: certificateRequest.id
      },
      justification,
      expiresAt: approvalPolicy.maxRequestTtl ? new Date(Date.now() + ms(approvalPolicy.maxRequestTtl)) : null,
      requesterUserId: requester.actor === ActorType.USER ? requester.actorId : null,
      machineIdentityId: requester.actor === ActorType.IDENTITY ? requester.actorId : null,
      requesterName: requester.name,
      requesterEmail: requester.email,
      deferApproverNotification: true
    });

  await certificateRequestDAL.updateById(certificateRequest.id, { approvalRequestId: approvalRequest.id }, tx);

  return {
    certificateRequestId: certificateRequest.id,
    approvalRequestId: approvalRequest.id,
    notifyApprovers
  };
};
