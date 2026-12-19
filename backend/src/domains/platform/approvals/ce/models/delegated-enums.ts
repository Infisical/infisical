export enum DelegatedApprovalPolicyType {
  ServiceNow = "servicenow"
}

export enum DelegatedApprovalRequestStatus {
  PendingDispatch = "pending_dispatch",
  WaitingApproval = "waiting_approval",
  FailedDispatch = "failed_dispatch",
  Approved = "approved",
  Rejected = "rejected",
  Failed = "failed"
}

export enum DelegatedApprovalCallbackEvent {
  SecretsManagementAccessRequest = "secrets_management.access_request"
}

export enum DelegatedApprovalDecision {
  Approved = "approved",
  Rejected = "rejected"
}

export enum DelegatedApprovalDecisionOutcome {
  Applied = "applied",
  Failed = "failed"
}
