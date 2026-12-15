import { ApprovalPolicyScope, ApprovalPolicyType, ApproverType } from "../approvalPolicies";
import { CrlReason } from "../certificates/enums";
import { TCodeSigningScope } from "../signers/types";

export enum ApprovalRequestStatus {
  Pending = "pending",
  Approved = "approved",
  Rejected = "rejected",
  Expired = "expired",
  Cancelled = "cancelled"
}

export enum ApprovalRequestStepStatus {
  Pending = "pending",
  InProgress = "in-progress",
  Completed = "completed",
  Rejected = "rejected"
}

export enum ApprovalRequestApprovalDecision {
  Approved = "approved",
  Rejected = "rejected"
}

export type ApprovalRequestApproval = {
  id: string;
  stepId: string;
  approverUserId: string;
  decision: ApprovalRequestApprovalDecision;
  comment?: string | null;
  createdAt: string;
  updatedAt: string;
};

export type ApprovalRequestStep = {
  id: string;
  requestId: string;
  name?: string | null;
  requiredApprovals: number;
  notifyApprovers?: boolean | null;
  stepNumber: number;
  status: ApprovalRequestStepStatus;
  startedAt?: string | null;
  completedAt?: string | null;
  approvers: {
    type: ApproverType;
    id: string;
  }[];
  approvals: ApprovalRequestApproval[];
  createdAt: string;
  updatedAt: string;
};

export type PamAccessRequestData = {
  accessDuration: string;
  resourceName?: string;
  accountName?: string;
};

export type CertRequestRequestData = {
  profileId: string;
  profileName: string;
  certificateRequest: {
    commonName?: string;
    organization?: string;
    organizationalUnit?: string;
    country?: string;
    state?: string;
    locality?: string;
    domainComponents?: string[];
    keyUsages?: string[];
    extendedKeyUsages?: string[];
    altNames?: Array<{ type: string; value: string }>;
    validity: { ttl: string };
    notBefore?: string;
    notAfter?: string;
    signatureAlgorithm?: string;
    keyAlgorithm?: string;
    basicConstraints?: {
      isCA: boolean;
      pathLength?: number;
    };
  };
  removeRootsFromChain?: boolean;
  certificateRequestId: string;
  renewal?: { certificateId: string; raisedByAutoRenewal?: boolean; certificateName?: string };
  // The certificate an EST or SCEP re-enrollment replaces. These renewals carry no `renewal`.
  renewalOfCertificateId?: string;
  renewalOfCertificateName?: string;
};

export const isCertRenewalRequest = (
  data: Pick<CertRequestRequestData, "renewal" | "renewalOfCertificateId">
) => Boolean(data.renewal || data.renewalOfCertificateId);

// How a request names the certificate it renews, which can differ from the common name it requests.
export const getRenewedCertificateName = (
  data: Pick<CertRequestRequestData, "renewal" | "renewalOfCertificateName">
) => data.renewal?.certificateName || data.renewalOfCertificateName;

export type CertRevocationRequestData = {
  certificateId: string;
  serialNumber: string;
  commonName: string;
  profileId: string;
  profileName: string;
  applicationId: string;
  revocationReason: CrlReason;
};

export type CertDeletionRequestData = {
  certificateId: string;
  serialNumber: string;
  commonName: string;
  friendlyName?: string | null;
  altNames?: string | null;
  profileId: string;
  profileName: string;
  applicationId: string;
};

export type TCertificateActionRequestData = CertRevocationRequestData | CertDeletionRequestData;

export type CodeSigningRequestData = {
  signerId: string;
  approvalPolicyId: string;
  signerName: string;
  justification?: string;
  requestedWindowDuration?: string;
  requestedSignings?: number;
  scope?: TCodeSigningScope;
};

export type TApprovalRequest = {
  id: string;
  projectId: string;
  policyId: string;
  scopeType?: ApprovalPolicyScope | string | null;
  scopeId?: string | null;
  type: ApprovalPolicyType;
  status: ApprovalRequestStatus;
  requesterId: string;
  requesterName: string;
  requesterEmail: string;
  justification?: string | null;
  expiresAt?: string | null;
  requestData: {
    version: number;
    requestData:
      | PamAccessRequestData
      | CertRequestRequestData
      | CertRevocationRequestData
      | CertDeletionRequestData
      | CodeSigningRequestData;
  };
  steps: ApprovalRequestStep[];
  canBreakGlass: boolean;
  canReview: boolean;
  // Only revocation and deletion requests carry this.
  approversCanNoLongerApprove?: boolean;
  isBreakGlass: boolean;
  bypassReason?: string | null;
  createdAt: string;
  updatedAt: string;
};

export type TCreateApprovalRequestDTO = {
  policyType: ApprovalPolicyType;
  scope: ApprovalPolicyScope;
  scopeId: string;
  justification?: string | null;
  requestDuration?: string | null;
  requestData: PamAccessRequestData | CertRequestRequestData | CodeSigningRequestData;
};

export type TGetApprovalRequestByIdDTO = {
  policyType: ApprovalPolicyType;
  requestId: string;
};

export type TListApprovalRequestsDTO = {
  policyType: ApprovalPolicyType;
  scope: ApprovalPolicyScope;
  scopeId: string;
};

export type TApproveApprovalRequestDTO = {
  policyType: ApprovalPolicyType;
  requestId: string;
  comment?: string;
};

export type TRejectApprovalRequestDTO = {
  policyType: ApprovalPolicyType;
  requestId: string;
  comment?: string;
};

export type TCancelApprovalRequestDTO = {
  policyType: ApprovalPolicyType;
  requestId: string;
};
