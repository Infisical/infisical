// Package models holds the approval domain's entities and rules: policies with their steps and approvers,
// requests with their review steps, and the grants an approval issues. Nothing here does I/O.
package models

// PolicyType names the product flow a policy gates.
type PolicyType string

const (
	PolicyTypePamAccess       PolicyType = "pam-access"
	PolicyTypeCertRequest     PolicyType = "cert-request"
	PolicyTypeCertRevocation  PolicyType = "cert-revocation"
	PolicyTypeCertDeletion    PolicyType = "cert-deletion"
	PolicyTypeCertCodeSigning PolicyType = "cert-code-signing"
	PolicyTypeSecretChange    PolicyType = "secret-change"
	PolicyTypeSecretAccess    PolicyType = "secret-access"
)

// IsPKI reports whether the type belongs to certificate management, whose routes also record telemetry.
func (t PolicyType) IsPKI() bool {
	switch t {
	case PolicyTypeCertRequest, PolicyTypeCertRevocation, PolicyTypeCertDeletion, PolicyTypeCertCodeSigning:
		return true
	case PolicyTypePamAccess, PolicyTypeSecretChange, PolicyTypeSecretAccess:
		return false
	}
	return false
}

// PolicyScope is where a policy lives and a request is judged.
type PolicyScope string

const (
	PolicyScopeProject        PolicyScope = "project"
	PolicyScopePkiApplication PolicyScope = "pki-application"
	PolicyScopeSigner         PolicyScope = "pki-signer"
	PolicyScopePamFolder      PolicyScope = "pam-folder"
)

// Valid reports whether s is one of the known scopes.
func (s PolicyScope) Valid() bool {
	switch s {
	case PolicyScopeProject, PolicyScopePkiApplication, PolicyScopeSigner, PolicyScopePamFolder:
		return true
	}
	return false
}

type ApproverType string

const (
	ApproverTypeGroup ApproverType = "group"
	ApproverTypeUser  ApproverType = "user"
)

type RequestStatus string

const (
	RequestStatusPending   RequestStatus = "pending"
	RequestStatusApproved  RequestStatus = "approved"
	RequestStatusRejected  RequestStatus = "rejected"
	RequestStatusExpired   RequestStatus = "expired"
	RequestStatusCancelled RequestStatus = "cancelled" //nolint:misspell // Stored and API status spelling.
	// Open and Closed are the two statuses of revisable review (secret change requests).
	RequestStatusOpen   RequestStatus = "open"
	RequestStatusClosed RequestStatus = "close"
)

type StepStatus string

const (
	StepStatusPending    StepStatus = "pending"
	StepStatusInProgress StepStatus = "in-progress"
	StepStatusCompleted  StepStatus = "completed"
)

type Decision string

const (
	DecisionApproved Decision = "approved"
	DecisionRejected Decision = "rejected"
)

type GrantStatus string

const (
	GrantStatusActive  GrantStatus = "active"
	GrantStatusExpired GrantStatus = "expired"
	GrantStatusRevoked GrantStatus = "revoked"
)

type EnforcementLevel string

const (
	EnforcementHard EnforcementLevel = "hard"
	EnforcementSoft EnforcementLevel = "soft"
)

// AccessStatus answers check-policy-match: what the caller holds for the resource.
type AccessStatus string

const (
	AccessStatusNone    AccessStatus = "none"
	AccessStatusPending AccessStatus = "pending"
	AccessStatusGranted AccessStatus = "granted"
)

// NotificationEvent is what a type's notification hook is asked to word.
type NotificationEvent string

const (
	NotificationRequested            NotificationEvent = "requested"
	NotificationApproved             NotificationEvent = "approved"
	NotificationRejected             NotificationEvent = "rejected"
	NotificationBypassed             NotificationEvent = "bypassed"
	NotificationAutoApproved         NotificationEvent = "auto-approved"
	NotificationApprovedActionFailed NotificationEvent = "approved-action-failed"
)

// RequestClosure is how a pending request ends without a decision.
type RequestClosure string

const (
	ClosureCancelled RequestClosure = "cancelled" //nolint:misspell // Stored and API status spelling.
	ClosureExpired   RequestClosure = "expired"
)

// AuditAction is the moment a type's audit hook may replace the generic audit event.
type AuditAction string

const (
	AuditRequestCreated      AuditAction = "request-created"
	AuditRequestReviewed     AuditAction = "request-reviewed"
	AuditRequestBypassed     AuditAction = "request-bypassed"
	AuditRequestAutoApproved AuditAction = "request-auto-approved"
	AuditGrantRevoked        AuditAction = "grant-revoked"
)

// PolicyManagementAction is what an actor wants to do with a scope's policies.
type PolicyManagementAction string

const (
	PolicyActionRead   PolicyManagementAction = "read"
	PolicyActionCreate PolicyManagementAction = "create"
	PolicyActionEdit   PolicyManagementAction = "edit"
	PolicyActionDelete PolicyManagementAction = "delete"
)
