import { OrgMembershipStatus, TApprovalRequests } from "@app/db/schemas";
import { TUserGroupMembershipDALFactory } from "@app/ee/services/group/user-group-membership-dal";
import { ActorType } from "@app/lib/auth/actor-types";
import { requestMemoKeys } from "@app/lib/request-context/memo-keys";
import { requestMemoize } from "@app/lib/request-context/request-memoizer";
import { getCertificateDisplayName } from "@app/services/certificate/certificate-fns";
import { TOrgDALFactory } from "@app/services/org/org-dal";

import { ApprovalPolicyType, ApproverType } from "./approval-policy-enums";
import { ApprovalPolicyStep, TApprovalRequestSubjectMetadata } from "./approval-policy-types";
import { TCertDeletionRequestData } from "./cert-deletion/cert-deletion-policy-types";
import {
  getRenewedCertificateId,
  getRenewedCertificateNameOfRequest
} from "./cert-request/cert-request-policy-schemas";
import { TCertRequestRequestData } from "./cert-request/cert-request-policy-types";
import { TCertRevocationRequestData } from "./cert-revocation/cert-revocation-policy-types";
import { TCodeSigningRequestData } from "./code-signing/code-signing-policy-types";
import { isCertificateActionPolicyType } from "./pki-approvers/certificate-action-policy-fns";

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
