package models

import (
	"encoding/json"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

// DelegatedPolicyType names the external system that reviews a delegated policy's requests.
type DelegatedPolicyType string

const DelegatedPolicyTypeServiceNow DelegatedPolicyType = "servicenow"

// DelegatedPolicyTypes lists every delegated approval system, in the order the options are listed.
var DelegatedPolicyTypes = []DelegatedPolicyType{DelegatedPolicyTypeServiceNow}

// Name is how the system is shown to users.
func (t DelegatedPolicyType) Name() string {
	if t == DelegatedPolicyTypeServiceNow {
		return "ServiceNow"
	}
	return string(t)
}

// ConnectionApp is the App Connection type a policy of this system must reference.
func (t DelegatedPolicyType) ConnectionApp() string {
	if t == DelegatedPolicyTypeServiceNow {
		return "servicenow"
	}
	return string(t)
}

// DelegatedRequestStatus is where a request stands in the external system that reviews it.
type DelegatedRequestStatus string

const (
	DelegatedStatusPendingDispatch DelegatedRequestStatus = "pending_dispatch"
	DelegatedStatusWaitingApproval DelegatedRequestStatus = "waiting_approval"
	DelegatedStatusFailedDispatch  DelegatedRequestStatus = "failed_dispatch"
	DelegatedStatusApproved        DelegatedRequestStatus = "approved"
	DelegatedStatusRejected        DelegatedRequestStatus = "rejected"
	DelegatedStatusFailed          DelegatedRequestStatus = "failed"
)

// DelegatedCallbackEvent is the event Infisical names when it hands a request over, returned unchanged by the
// external system in its callback.
type DelegatedCallbackEvent string

const DelegatedCallbackSecretsAccessRequest DelegatedCallbackEvent = "secrets_management.access_request"

// DelegatedCallbackEvents lists every callback event.
var DelegatedCallbackEvents = []DelegatedCallbackEvent{DelegatedCallbackSecretsAccessRequest}

const delegatedStatusReasonMaxChars = 1000

// DelegatedPolicyRecord is a policy's delegated approver as stored.
type DelegatedPolicyRecord struct {
	ID           string
	PolicyID     string
	Type         DelegatedPolicyType
	ConnectionID string
	CreatedAt    time.Time
	UpdatedAt    time.Time
}

// DelegatedPolicy hands every request made against an approval policy to an external system instead of
// Infisical approvers.
type DelegatedPolicy struct{ rec DelegatedPolicyRecord }

func NewDelegatedPolicy(policyID string, policyType DelegatedPolicyType, connectionID string, now time.Time) *DelegatedPolicy {
	return &DelegatedPolicy{rec: DelegatedPolicyRecord{
		ID: uuid.NewString(), PolicyID: policyID, Type: policyType, ConnectionID: connectionID, CreatedAt: now, UpdatedAt: now,
	}}
}

func RestoreDelegatedPolicy(rec *DelegatedPolicyRecord) *DelegatedPolicy {
	return &DelegatedPolicy{rec: *rec}
}

func (p *DelegatedPolicy) Record() DelegatedPolicyRecord { return p.rec }
func (p *DelegatedPolicy) PolicyID() string              { return p.rec.PolicyID }
func (p *DelegatedPolicy) Type() DelegatedPolicyType     { return p.rec.Type }
func (p *DelegatedPolicy) ConnectionID() string          { return p.rec.ConnectionID }

// Retarget points the policy at another system or connection. It reports false when nothing changed, so the
// caller can skip the write.
func (p *DelegatedPolicy) Retarget(policyType *DelegatedPolicyType, connectionID *string) bool {
	next := p.rec
	if policyType != nil {
		next.Type = *policyType
	}
	if connectionID != nil {
		next.ConnectionID = *connectionID
	}
	if next.Type == p.rec.Type && next.ConnectionID == p.rec.ConnectionID {
		return false
	}
	p.rec = next
	return true
}

// AssertPolicyTypeSupportsDelegation refuses every policy type but secret access.
func AssertPolicyTypeSupportsDelegation(policyType string) error {
	if PolicyType(policyType) != PolicyTypeSecretAccess {
		return errutil.BadRequest("Only secret access policies can be handled by a delegated approval system. Remove delegatedApproval from the request.")
	}
	return nil
}

// DelegatedPolicySettings is what a delegated policy may not combine with.
type DelegatedPolicySettings struct {
	EnforcementLevel     string
	ApproverCount        int
	BypasserCount        int
	AllowedSelfApprovals bool
}

// AssertDelegatedPolicyConstraints refuses settings the external system makes meaningless: Infisical
// approvers, break glass and self approval.
func AssertDelegatedPolicyConstraints(s DelegatedPolicySettings) error {
	switch {
	case s.ApproverCount > 0:
		return errutil.BadRequest("Policies handled by a delegated approval system cannot have approvers, since the delegated approval system reviews their requests. Remove the approvers.")
	case s.EnforcementLevel == "soft":
		return errutil.BadRequest("Policies handled by a delegated approval system cannot use soft enforcement, since break glass is not available for them. Set enforcementLevel to 'hard'.")
	case s.BypasserCount > 0:
		return errutil.BadRequest("Policies handled by a delegated approval system cannot have bypassers, since break glass is not available for them.")
	case s.AllowedSelfApprovals:
		return errutil.BadRequest("Policies handled by a delegated approval system cannot allow self approvals. Set allowedSelfApprovals to false.")
	}
	return nil
}

// DelegatedProviderDetails is how the external system identifies the request to its own users.
type DelegatedProviderDetails struct {
	Type         DelegatedPolicyType `json:"type"`
	RecordNumber string              `json:"recordNumber"`
}

// DelegatedRequestDetails is the shape of the details column.
type DelegatedRequestDetails struct {
	StatusReason *string                   `json:"statusReason,omitempty"`
	Provider     *DelegatedProviderDetails `json:"provider,omitempty"`
}

// DelegatedRequestRecord is a delegated request as stored.
type DelegatedRequestRecord struct {
	ID                      string
	RequestID               string
	ProviderType            DelegatedPolicyType
	Status                  DelegatedRequestStatus
	Details                 DelegatedRequestDetails
	EncryptedCallbackToken  []byte
	ProviderRequestID       *string
	CallbackAttempts        int
	DecisionReadRequestedAt *time.Time
	DispatchEventID         string
	CreatedAt               time.Time
	UpdatedAt               time.Time
}

// DelegatedRequest is an approval request handed to an external system. Its status only changes through a
// DelegatedTransition, which the store applies as one conditional update so concurrent workers cannot
// overwrite each other.
type DelegatedRequest struct{ rec DelegatedRequestRecord }

func NewDelegatedRequest(requestID string, providerType DelegatedPolicyType, now time.Time) *DelegatedRequest {
	return &DelegatedRequest{rec: DelegatedRequestRecord{
		ID: uuid.NewString(), RequestID: requestID, ProviderType: providerType, Status: DelegatedStatusPendingDispatch,
		DispatchEventID: uuid.NewString(), CreatedAt: now, UpdatedAt: now,
	}}
}

func RestoreDelegatedRequest(rec *DelegatedRequestRecord) *DelegatedRequest {
	return &DelegatedRequest{rec: *rec}
}

func (r *DelegatedRequest) Record() DelegatedRequestRecord    { return r.rec }
func (r *DelegatedRequest) ID() string                        { return r.rec.ID }
func (r *DelegatedRequest) RequestID() string                 { return r.rec.RequestID }
func (r *DelegatedRequest) ProviderType() DelegatedPolicyType { return r.rec.ProviderType }
func (r *DelegatedRequest) Status() DelegatedRequestStatus    { return r.rec.Status }
func (r *DelegatedRequest) EncryptedCallbackToken() []byte    { return r.rec.EncryptedCallbackToken }
func (r *DelegatedRequest) CallbackAttempts() int             { return r.rec.CallbackAttempts }
func (r *DelegatedRequest) DispatchEventID() string           { return r.rec.DispatchEventID }
func (r *DelegatedRequest) Details() DelegatedRequestDetails  { return r.rec.Details }
func (r *DelegatedRequest) IsWaitingApproval() bool {
	return r.rec.Status == DelegatedStatusWaitingApproval
}
func (r *DelegatedRequest) HasFailedDispatch() bool {
	return r.rec.Status == DelegatedStatusFailedDispatch
}
func (r *DelegatedRequest) HasCallbackToken() bool { return len(r.rec.EncryptedCallbackToken) > 0 }
func (r *DelegatedRequest) IsSupersededFor(eventID string) bool {
	return r.rec.DispatchEventID != eventID
}

// IsFinal reports whether the external system's outcome is settled.
func (r *DelegatedRequest) IsFinal() bool {
	switch r.rec.Status {
	case DelegatedStatusApproved, DelegatedStatusRejected, DelegatedStatusFailed:
		return true
	case DelegatedStatusPendingDispatch, DelegatedStatusWaitingApproval, DelegatedStatusFailedDispatch:
		return false
	}
	return false
}

// IsAwaitingDispatch reports whether the request has not reached the external system yet.
func (r *DelegatedRequest) IsAwaitingDispatch() bool {
	return r.rec.Status == DelegatedStatusPendingDispatch || r.rec.Status == DelegatedStatusFailedDispatch
}

// DelegatedTransition is one conditional status change: it only applies while the row still holds Expected, so
// when workers race only one gets the row back.
type DelegatedTransition struct {
	ExpectedStatus          *DelegatedRequestStatus
	ExpectedDispatchEventID *string
	Status                  *DelegatedRequestStatus
	ProviderRequestID       *string
	DispatchEventID         *string
	ClearDecisionRead       bool
	// DetailsPatch is merged into the stored details. A key mapped to nil clears it.
	DetailsPatch map[string]any
}

func statusPtr(s DelegatedRequestStatus) *DelegatedRequestStatus { return &s }

func statusReason(reason string) map[string]any {
	runes := []rune(reason)
	if len(runes) > delegatedStatusReasonMaxChars {
		runes = runes[:delegatedStatusReasonMaxChars]
	}
	return map[string]any{"statusReason": string(runes)}
}

func providerPatch(patch map[string]any, details *DelegatedProviderDetails) map[string]any {
	if details != nil {
		patch["provider"] = details
	}
	return patch
}

// TransitionDeliver records a successful dispatch.
func TransitionDeliver(providerRequestID string, details *DelegatedProviderDetails) *DelegatedTransition {
	return &DelegatedTransition{
		ExpectedStatus: statusPtr(DelegatedStatusPendingDispatch), Status: statusPtr(DelegatedStatusWaitingApproval),
		ProviderRequestID: &providerRequestID, DetailsPatch: providerPatch(map[string]any{"statusReason": nil}, details),
	}
}

// TransitionRecordDelivery records the provider id even when the row already left pending_dispatch.
func TransitionRecordDelivery(providerRequestID string, details *DelegatedProviderDetails) *DelegatedTransition {
	return &DelegatedTransition{ProviderRequestID: &providerRequestID, DetailsPatch: providerPatch(map[string]any{}, details)}
}

// TransitionFailDispatch offers a resend while the outbox may still retry.
func TransitionFailDispatch(dispatchEventID, reason string) *DelegatedTransition {
	return &DelegatedTransition{
		ExpectedStatus: statusPtr(DelegatedStatusPendingDispatch), ExpectedDispatchEventID: &dispatchEventID,
		Status: statusPtr(DelegatedStatusFailedDispatch), DetailsPatch: statusReason(reason),
	}
}

// TransitionCloseUndelivered records that the outbox gave up on this event.
func TransitionCloseUndelivered(dispatchEventID, reason string) *DelegatedTransition {
	return &DelegatedTransition{
		ExpectedStatus: statusPtr(DelegatedStatusPendingDispatch), ExpectedDispatchEventID: &dispatchEventID,
		Status: statusPtr(DelegatedStatusFailed), DetailsPatch: statusReason(reason),
	}
}

// TransitionReopenDispatch lets an outbox retry of this event dispatch again.
func TransitionReopenDispatch(dispatchEventID string) *DelegatedTransition {
	return &DelegatedTransition{
		ExpectedStatus: statusPtr(DelegatedStatusFailedDispatch), ExpectedDispatchEventID: &dispatchEventID,
		Status: statusPtr(DelegatedStatusPendingDispatch), DetailsPatch: map[string]any{"statusReason": nil},
	}
}

// TransitionResend supersedes the event still in the outbox with a new one.
func TransitionResend(dispatchEventID string) *DelegatedTransition {
	return &DelegatedTransition{ExpectedStatus: statusPtr(DelegatedStatusFailedDispatch), DispatchEventID: &dispatchEventID}
}

// TransitionFail closes a request still waiting for a decision; one already decided keeps its outcome.
func TransitionFail(reason string) *DelegatedTransition {
	return &DelegatedTransition{
		ExpectedStatus: statusPtr(DelegatedStatusWaitingApproval), Status: statusPtr(DelegatedStatusFailed),
		DetailsPatch: statusReason(reason),
	}
}

// TransitionCancel is conditional on the status the canceller read, since dispatch moves the row without
// locking the approval request. Any later callback is refused.
func TransitionCancel(from DelegatedRequestStatus, reason string) *DelegatedTransition {
	return &DelegatedTransition{
		ExpectedStatus: &from, Status: statusPtr(DelegatedStatusFailed), ClearDecisionRead: true,
		DetailsPatch: statusReason(reason),
	}
}

// TransitionDecide applies the external system's decision.
func TransitionDecide(approved bool) *DelegatedTransition {
	status := DelegatedStatusRejected
	if approved {
		status = DelegatedStatusApproved
	}
	return &DelegatedTransition{
		ExpectedStatus: statusPtr(DelegatedStatusWaitingApproval), Status: &status,
		DetailsPatch: map[string]any{"statusReason": nil},
	}
}

// TransitionAwaitDecision records that no decision was made yet. After the last attempt the read-back claim is
// released so the next callback can start a new one right away.
func TransitionAwaitDecision(reason string, finalAttempt bool) *DelegatedTransition {
	return &DelegatedTransition{
		ExpectedStatus: statusPtr(DelegatedStatusWaitingApproval), ClearDecisionRead: finalAttempt,
		DetailsPatch: statusReason(reason),
	}
}

// Matches reports whether the transition applies to a row in this state.
func (t *DelegatedTransition) Matches(rec *DelegatedRequestRecord) bool {
	if t.ExpectedStatus != nil && *t.ExpectedStatus != rec.Status {
		return false
	}
	return t.ExpectedDispatchEventID == nil || *t.ExpectedDispatchEventID == rec.DispatchEventID
}

// DetailsPatchJSON is the patch as a JSON object, or nil when there is nothing to merge.
func (t *DelegatedTransition) DetailsPatchJSON() ([]byte, error) {
	if len(t.DetailsPatch) == 0 {
		return nil, nil
	}
	return json.Marshal(t.DetailsPatch)
}

// DelegatedBlocker is why a request can no longer be handed to, or decided by, an external system.
type DelegatedBlocker string

const (
	DelegatedBlockerMissing       DelegatedBlocker = "missing"
	DelegatedBlockerNotPending    DelegatedBlocker = "not_pending"
	DelegatedBlockerExpired       DelegatedBlocker = "expired"
	DelegatedBlockerPolicyRemoved DelegatedBlocker = "policy_removed"
)

// FindDelegatedBlocker checks in the order the callers report it. A nil request is missing.
func FindDelegatedBlocker(request *Request, hasDelegatedPolicy bool, now time.Time) DelegatedBlocker {
	switch {
	case request == nil:
		return DelegatedBlockerMissing
	case !request.IsPending():
		return DelegatedBlockerNotPending
	case request.IsExpired(now):
		return DelegatedBlockerExpired
	case !hasDelegatedPolicy:
		return DelegatedBlockerPolicyRemoved
	}
	return ""
}
