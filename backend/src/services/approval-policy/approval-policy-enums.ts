import { ApprovalPolicyType } from "@app/domains/platform/approvals/ce/module";

export {
  ApprovalAuditAction,
  ApprovalNotificationEvent,
  ApprovalPolicyScope,
  ApprovalPolicyType,
  ApprovalRequestApprovalDecision,
  ApprovalRequestClosure,
  ApprovalRequestGrantStatus,
  ApprovalRequestStatus,
  ApprovalRequestStepStatus,
  ApproverType,
  CertRequestPolicyOperation,
  EnforcementLevel
} from "@app/domains/platform/approvals/ce/module";

export const PKI_APPROVAL_POLICY_TYPES = [
  ApprovalPolicyType.CertRequest,
  ApprovalPolicyType.CertRevocation,
  ApprovalPolicyType.CertDeletion,
  ApprovalPolicyType.CertCodeSigning
];
