export enum ApprovalNotificationEvent {
  Requested = "requested",
  Approved = "approved",
  Rejected = "rejected",
  Bypassed = "bypassed",
  AutoApproved = "auto-approved",
  ApprovedActionFailed = "approved-action-failed"
}

export enum ApprovalRequestClosure {
  Cancelled = "cancelled",
  Expired = "expired"
}

export enum ApprovalAuditAction {
  RequestCreated = "request-created",
  RequestReviewed = "request-reviewed",
  RequestBypassed = "request-bypassed",
  RequestAutoApproved = "request-auto-approved",
  GrantRevoked = "grant-revoked"
}

export enum ApprovalPolicyType {
  PamAccess = "pam-access",
  CertRequest = "cert-request",
  CertRevocation = "cert-revocation",
  CertDeletion = "cert-deletion",
  CertCodeSigning = "cert-code-signing",
  SecretChange = "secret-change",
  SecretAccess = "secret-access"
}

// The types whose policies cover certificate profiles.
export const CERTIFICATE_POLICY_TYPES = [
  ApprovalPolicyType.CertRequest,
  ApprovalPolicyType.CertRevocation,
  ApprovalPolicyType.CertDeletion
];

export const PKI_APPROVAL_POLICY_TYPES = [...CERTIFICATE_POLICY_TYPES, ApprovalPolicyType.CertCodeSigning];

export enum ApprovalPolicyScope {
  Project = "project",
  PkiApplication = "pki-application",
  Signer = "pki-signer",
  PamFolder = "pam-folder"
}

export enum ApproverType {
  Group = "group",
  User = "user"
}

export enum ApprovalRequestStatus {
  Pending = "pending",
  Approved = "approved",
  Rejected = "rejected",
  Expired = "expired",
  Cancelled = "cancelled",
  Open = "open",
  Closed = "close"
}

export enum ApprovalRequestStepStatus {
  Pending = "pending",
  InProgress = "in-progress",
  Completed = "completed"
}

export enum ApprovalRequestApprovalDecision {
  Approved = "approved",
  Rejected = "rejected"
}

export enum ApprovalRequestGrantStatus {
  Active = "active",
  Expired = "expired",
  Revoked = "revoked"
}

export enum EnforcementLevel {
  Hard = "hard",
  Soft = "soft"
}

export enum CertRequestPolicyOperation {
  Issuance = "issuance",
  Renewal = "renewal"
}
