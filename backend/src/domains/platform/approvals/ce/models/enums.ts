export enum ApprovalNotificationEvent {
  Requested = "requested",
  Approved = "approved",
  Rejected = "rejected",
  Bypassed = "bypassed",
  AutoApproved = "auto-approved",
  ApprovedActionFailed = "approved-action-failed"
}

export const isApprovalDecisionEvent = (
  event: ApprovalNotificationEvent
): event is ApprovalNotificationEvent.Approved | ApprovalNotificationEvent.Rejected =>
  event === ApprovalNotificationEvent.Approved || event === ApprovalNotificationEvent.Rejected;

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

export const PKI_APPROVAL_POLICY_TYPES = [
  ApprovalPolicyType.CertRequest,
  ApprovalPolicyType.CertRevocation,
  ApprovalPolicyType.CertDeletion,
  ApprovalPolicyType.CertCodeSigning
];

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

// How a request's reviews count. A final review decides the request when it is recorded. A revisable review
// (secret change) can be changed by its reviewer, a rejection leaves the request open, and whether the reviews
// suffice is judged when the requester merges, against the approvers eligible then.
export enum ApprovalReviewMode {
  Final = "final",
  Revisable = "revisable"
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

export enum ApprovalAccessStatus {
  None = "none",
  Pending = "pending",
  Granted = "granted"
}

export enum StepShortfallKind {
  NoApprovers = "no-approvers",
  TooFewApprovers = "too-few-approvers"
}

export enum ReviewOutcomeKind {
  // The decision counted, and the step still needs more approvals.
  Recorded = "recorded",
  // The step completed and the next one started; its approvers are owed a notice.
  StepAdvanced = "step-advanced",
  Approved = "approved",
  Rejected = "rejected"
}

// What a caller does to a policy, which a type's assertCanManagePolicy authorizes. Same values as the Application
// approval policy permission actions, so a type passes it straight through.
export enum PolicyManagementAction {
  Read = "read",
  Create = "create",
  Edit = "edit",
  Delete = "delete"
}

// Subjects and the one constraint the auto-approval tables store without a request form field. Same values as the
// auto-approval engine's constants.
export enum AutoApprovalBuiltInSubject {
  Requester = "requester",
  Ai = "ai",
  DevicePosture = "device-posture"
}

export const AUTO_APPROVAL_DEVICE_POSTURE_CONSTRAINT = "passes";
