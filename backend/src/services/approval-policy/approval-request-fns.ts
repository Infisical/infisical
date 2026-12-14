import { Knex } from "knex";

import { OrgMembershipStatus, TApprovalRequestApprovals, TApprovalRequests } from "@app/db/schemas";
import { TUserGroupMembershipDALFactory } from "@app/ee/services/group/user-group-membership-dal";
import { ActorType } from "@app/lib/auth/actor-types";
import { BadRequestError } from "@app/lib/errors";
import { requestMemoKeys } from "@app/lib/request-context/memo-keys";
import { requestMemoize } from "@app/lib/request-context/request-memoizer";
import { getCertificateDisplayName } from "@app/services/certificate/certificate-fns";
import { TOrgDALFactory } from "@app/services/org/org-dal";

import {
  ApprovalPolicyType,
  ApprovalRequestApprovalDecision,
  ApprovalRequestStatus,
  ApprovalRequestStepStatus,
  ApproverType
} from "./approval-policy-enums";
import { ApprovalPolicyStep, TApprovalRequestData, TApprovalRequestSubjectMetadata } from "./approval-policy-types";
import {
  TApprovalRequestApprovalsDALFactory,
  TApprovalRequestDALFactory,
  TApprovalRequestStepEligibleApproversDALFactory,
  TApprovalRequestStepsDALFactory
} from "./approval-request-dal";
import { AUTO_APPROVAL_UNUSED_CONSTRAINT, TAutoApprovalEvidence } from "./auto-approval/auto-approval-types";
import { TCertDeletionRequestData } from "./cert-deletion/cert-deletion-policy-types";
import {
  getRenewedCertificateId,
  getRenewedCertificateNameOfRequest
} from "./cert-request/cert-request-policy-schemas";
import { TCertRequestRequestData } from "./cert-request/cert-request-policy-types";
import { TCertRevocationRequestData } from "./cert-revocation/cert-revocation-policy-types";
import { TCodeSigningRequestData } from "./code-signing/code-signing-policy-types";
import { isCertificateActionPolicyType } from "./pki-approvers/certificate-action-policy-fns";

export interface TCreateApprovalRequestWithStepsParams {
  projectId: string;
  organizationId: string;
  policyId: string;
  policyType: ApprovalPolicyType;
  policySteps: ApprovalPolicyStep[];
  requestData: TApprovalRequestData;
  status?: ApprovalRequestStatus;
  justification?: string | null;
  expiresAt?: Date | null;
  requesterUserId?: string | null;
  machineIdentityId?: string | null;
  requesterName: string;
  requesterEmail: string;
  scopeType?: string | null;
  scopeId?: string | null;
  autoApprovalEvidence?: TAutoApprovalEvidence | null;
  // Set when a rule approved the request on creation, which completes every step
  autoApprovedAt?: Date | null;
}

export type TApprovalRequestWithSteps = TApprovalRequests & {
  steps: Array<{
    id: string;
    requestId: string;
    stepNumber: number;
    name: string | null;
    status: string;
    requiredApprovals: number;
    notifyApprovers?: boolean | null;
    startedAt?: Date | null;
    completedAt?: Date | null;
    createdAt?: Date;
    updatedAt?: Date;
    approvers: Array<{ type: ApproverType; id: string }>;
    approvals: Array<unknown>;
  }>;
};

type TInsertApprovalRequestStepsDeps = {
  approvalRequestStepsDAL: Pick<TApprovalRequestStepsDALFactory, "create">;
  approvalRequestStepEligibleApproversDAL: Pick<TApprovalRequestStepEligibleApproversDALFactory, "create">;
};

export const insertApprovalRequestSteps = async (
  {
    requestId,
    policySteps,
    completedAt
  }: { requestId: string; policySteps: ApprovalPolicyStep[]; completedAt?: Date | null },
  { approvalRequestStepsDAL, approvalRequestStepEligibleApproversDAL }: TInsertApprovalRequestStepsDeps,
  tx: Knex
) =>
  Promise.all(
    policySteps.map(async (step, i) => {
      const stepNum = i + 1;
      const pendingStatus = stepNum === 1 ? ApprovalRequestStepStatus.InProgress : ApprovalRequestStepStatus.Pending;
      const newStep = await approvalRequestStepsDAL.create(
        {
          requestId,
          stepNumber: stepNum,
          name: step.name ?? null,
          status: completedAt ? ApprovalRequestStepStatus.Completed : pendingStatus,
          requiredApprovals: step.requiredApprovals,
          notifyApprovers: step.notifyApprovers ?? false,
          startedAt: completedAt ?? (stepNum === 1 ? new Date() : null),
          completedAt: completedAt ?? null
        },
        tx
      );

      await Promise.all(
        step.approvers.map((approver) =>
          approvalRequestStepEligibleApproversDAL.create(
            {
              stepId: newStep.id,
              userId: approver.type === ApproverType.User ? approver.id : null,
              groupId: approver.type === ApproverType.Group ? approver.id : null
            },
            tx
          )
        )
      );

      return {
        ...newStep,
        approvers: step.approvers,
        approvals: []
      };
    })
  );

export const createApprovalRequestWithSteps = async (
  {
    projectId,
    organizationId,
    policyId,
    policyType,
    policySteps,
    requestData,
    status = ApprovalRequestStatus.Pending,
    justification,
    expiresAt,
    requesterUserId,
    machineIdentityId,
    requesterName,
    requesterEmail,
    scopeType,
    scopeId,
    autoApprovalEvidence,
    autoApprovedAt
  }: TCreateApprovalRequestWithStepsParams,
  dependencies: {
    approvalRequestDAL: Pick<TApprovalRequestDALFactory, "create" | "transaction">;
  } & TInsertApprovalRequestStepsDeps,
  externalTx?: Knex,
  onCreated?: (request: TApprovalRequests, tx: Knex) => Promise<void>
): Promise<TApprovalRequestWithSteps> => {
  const { approvalRequestDAL, approvalRequestStepsDAL, approvalRequestStepEligibleApproversDAL } = dependencies;

  const createRequestAndSteps = async (tx: Knex) => {
    const newRequest = await approvalRequestDAL.create(
      {
        projectId,
        organizationId,
        policyId,
        requesterId: requesterUserId ?? null,
        machineIdentityId: machineIdentityId ?? null,
        requesterName,
        requesterEmail,
        type: policyType,
        status,
        justification,
        currentStep: 1,
        requestData: { version: 1, requestData },
        expiresAt,
        scopeType: scopeType ?? null,
        scopeId: scopeId ?? null,
        ...(autoApprovalEvidence && { autoApprovalEvidence }),
        ...(autoApprovedAt && { autoApprovedAt })
      },
      tx
    );

    const newSteps = await insertApprovalRequestSteps(
      { requestId: newRequest.id, policySteps, completedAt: autoApprovedAt },
      { approvalRequestStepsDAL, approvalRequestStepEligibleApproversDAL },
      tx
    );

    await onCreated?.(newRequest, tx);
    return { request: newRequest, steps: newSteps };
  };

  const { request, steps } = externalTx
    ? await createRequestAndSteps(externalTx)
    : await approvalRequestDAL.transaction(createRequestAndSteps);

  return { ...request, steps } as TApprovalRequestWithSteps;
};

type TAutoApprovalLinkedRecord = {
  policyId: string;
  connectionId: string;
  subject: string;
  stableId: string;
  recordId: string;
};

// Inputs a rule requires to be unused whose record an earlier approved request on this policy already linked
// Two requests can pass the reuse check at once, so the approving one locks and rechecks its records
export const claimUnusedAutoApprovalRecords = async (
  {
    policyId,
    evidence,
    isRecordUsed
  }: {
    policyId: string;
    evidence: TAutoApprovalEvidence;
    isRecordUsed: (record: TAutoApprovalLinkedRecord, tx: Knex) => Promise<boolean>;
  },
  tx: Knex
) => {
  const rule = evidence.rules.find((candidate) => candidate.id === evidence.approvedByRuleId);
  const claimed = evidence.inputs.filter((input) =>
    rule?.conditions.some(
      (condition) =>
        condition.constraint === AUTO_APPROVAL_UNUSED_CONSTRAINT &&
        condition.connectionId === input.connectionId &&
        condition.subject === input.subject
    )
  );
  if (!claimed.length) return;

  const keys = claimed.map(
    (input) => `auto-approval:${policyId}:${input.connectionId}:${input.subject}:${input.stableId}`
  );
  await tx.raw("SELECT pg_advisory_xact_lock(hashtext(key)) FROM unnest(?::text[]) AS key ORDER BY key", [keys]);

  const used = await Promise.all(
    claimed.map(async (input) =>
      (await isRecordUsed(
        {
          policyId,
          connectionId: input.connectionId,
          subject: input.subject,
          stableId: input.stableId,
          recordId: input.id
        },
        tx
      ))
        ? input
        : null
    )
  );
  const taken = used.find(Boolean);
  if (taken) {
    throw new BadRequestError({ message: `${taken.label} ${taken.id} was just used for another request` });
  }
};

export const isEligibleStepApprover = (
  step: { approvers: { type: ApproverType; id: string }[] },
  userId: string,
  userGroupIds: Set<string>
): boolean =>
  step.approvers.some(
    (approver) =>
      (approver.type === ApproverType.User && approver.id === userId) ||
      (approver.type === ApproverType.Group && userGroupIds.has(approver.id))
  );

export type TUpsertApprovalRequestStepDecisionParams = {
  stepId: string;
  approverUserId: string;
  decision: ApprovalRequestApprovalDecision;
  comment?: string | null;
};

export const upsertApprovalRequestStepDecision = async (
  { stepId, approverUserId, decision, comment }: TUpsertApprovalRequestStepDecisionParams,
  {
    approvalRequestApprovalsDAL
  }: { approvalRequestApprovalsDAL: Pick<TApprovalRequestApprovalsDALFactory, "findOne" | "create" | "updateById"> },
  tx: Knex
): Promise<TApprovalRequestApprovals> => {
  const existing = await approvalRequestApprovalsDAL.findOne({ stepId, approverUserId }, tx);
  if (existing) {
    return approvalRequestApprovalsDAL.updateById(existing.id, { decision, comment: comment ?? null }, tx);
  }
  return approvalRequestApprovalsDAL.create({ stepId, approverUserId, decision, comment: comment ?? null }, tx);
};

export const resolveStepApproverUserIds = async (
  step: ApprovalPolicyStep,
  userGroupMembershipDAL: Pick<TUserGroupMembershipDALFactory, "find">
): Promise<Set<string>> => {
  const userIds = new Set<string>();

  for await (const approver of step.approvers) {
    if (approver.type === ApproverType.User) {
      userIds.add(approver.id);
    } else if (approver.type === ApproverType.Group) {
      const members = await requestMemoize(requestMemoKeys.groupMembers(approver.id), () =>
        userGroupMembershipDAL.find({ groupId: approver.id })
      );
      members.forEach((member) => userIds.add(member.userId));
    }
  }

  return userIds;
};

// An approval request has no name, so an audit event names it by who asked and under which policy.
export const getApprovalRequestAuditLabel = (
  request: Pick<TApprovalRequests, "id" | "requesterName" | "requesterEmail">,
  policy: { name: string } | undefined | null
) => ({
  approvalRequestId: request.id,
  approvalPolicyName: policy?.name,
  requesterName: request.requesterName,
  requesterEmail: request.requesterEmail || undefined
});

export const getApprovalRequestSubjectMetadata = (
  request: Pick<TApprovalRequests, "type" | "requestData">
): TApprovalRequestSubjectMetadata => {
  const requestData = (request.requestData as { requestData?: unknown } | null)?.requestData;
  if (!requestData) return {};

  if (request.type === ApprovalPolicyType.CertRequest) {
    const certRequestData = requestData as TCertRequestRequestData;
    const { certificateRequestId, certificateRequest, profileName } = certRequestData;
    const renewedCertificateId = getRenewedCertificateId(certRequestData);
    const renewedCertificateName = getRenewedCertificateNameOfRequest(certRequestData);
    return {
      certificateRequestId,
      ...(renewedCertificateId && { certificateId: renewedCertificateId }),
      ...(renewedCertificateName && { certificateName: renewedCertificateName }),
      commonName: certificateRequest?.commonName,
      profileName
    };
  }

  if (isCertificateActionPolicyType(request.type)) {
    const actionData = requestData as TCertRevocationRequestData | TCertDeletionRequestData;
    const { certificateId, commonName, profileName } = actionData;
    // A certificate with only SANs has an empty common name, so the event also carries a name that falls back to the
    // friendly name and then the serial.
    return { certificateId, certificateName: getCertificateDisplayName(actionData), commonName, profileName };
  }

  if (request.type === ApprovalPolicyType.CertCodeSigning) {
    const { signerId, signerName } = requestData as TCodeSigningRequestData;
    return { signerId, signerName };
  }

  return {};
};

// The same bar as signing in: a deactivated or not-yet-accepted member can't act on a request from Slack or be sent
// the requester's notifications.
export const isActiveOrgMember = async (
  orgDAL: Pick<TOrgDALFactory, "findEffectiveOrgMembership" | "findById">,
  userId: string,
  orgId: string
) => {
  const membership = await orgDAL.findEffectiveOrgMembership({
    actorType: ActorType.USER,
    actorId: userId,
    orgId,
    status: OrgMembershipStatus.Accepted
  });
  if (!membership?.isActive) return false;

  const org = await orgDAL.findById(orgId);
  if (!org) return false;
  if (!org.rootOrgId || org.rootOrgId === org.id) return true;
  // Signing in to a sub-org also needs an active membership in its root org.
  const rootMembership = await orgDAL.findEffectiveOrgMembership({
    actorType: ActorType.USER,
    actorId: userId,
    orgId: org.rootOrgId,
    acceptAnyStatus: true
  });
  return Boolean(rootMembership?.isActive);
};
