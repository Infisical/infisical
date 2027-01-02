package models

import (
	"encoding/json"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

const (
	msgNotPending = "Request is not pending"
	msgExpired    = "Request has expired"
	msgNotOpen    = "You can only review open approval requests"
)

// ReviewOutcomeKind is what a single approve or reject did to the request.
type ReviewOutcomeKind string

const (
	ReviewRecorded     ReviewOutcomeKind = "recorded"
	ReviewStepAdvanced ReviewOutcomeKind = "step-advanced"
	ReviewApproved     ReviewOutcomeKind = "approved"
	ReviewRejected     ReviewOutcomeKind = "rejected"
)

// ReviewOutcome reports what a decision did. ApproversToNotify is set when the request moved to a next step.
type ReviewOutcome struct {
	Kind              ReviewOutcomeKind
	ApproversToNotify []Approver
}

// CompletesRequest reports whether the decision approved the whole request.
func (o ReviewOutcome) CompletesRequest() bool { return o.Kind == ReviewApproved }

// ReviewMode separates requests decided once (pending → approved/rejected) from requests whose reviews can be
// revised until they are merged (open ⇄ close).
type ReviewMode string

const (
	ReviewModeFinal     ReviewMode = "final"
	ReviewModeRevisable ReviewMode = "revisable"
)

// RequestRecord is a request as stored. Payload is the bare request data; stores wrap it in the
// {version, requestData} envelope the column holds.
type RequestRecord struct {
	ID                   string
	ProjectID            string
	OrganizationID       string
	PolicyID             *string
	Type                 string
	Status               RequestStatus
	Requester            Requester
	Justification        *string
	CurrentStep          int
	Payload              json.RawMessage
	ExpiresAt            *time.Time
	ScopeType            *string
	ScopeID              *string
	AutoApprovedAt       *time.Time
	AutoApprovalEvidence json.RawMessage
	CreatedAt            time.Time
	UpdatedAt            time.Time
	Steps                []RequestStepRecord
}

// RequestPolicy is the part of a policy a request copies when it opens.
type RequestPolicy struct {
	ID        string
	Type      string
	ScopeType *string
	ScopeID   *string
	Steps     []PolicyStep
}

// OpenRequestInput is what opening a request takes.
type OpenRequestInput struct {
	ProjectID            string
	OrganizationID       string
	Policy               RequestPolicy
	Requester            Requester
	Payload              json.RawMessage
	Justification        *string
	ExpiresAt            *time.Time
	AutoApprovalEvidence json.RawMessage
}

// ReviewShortfall names the first step of a revisable request still missing approvals from live approvers.
type ReviewShortfall struct {
	StepNumber        int
	RequiredApprovals int
	ApprovedCount     int
}

// Request is an approval request: the snapshot of the policy's steps it must pass, the decisions made so far,
// and its status. Every status change goes through a method here, and stores save conditionally on
// PersistedStatus so two concurrent decisions cannot both win.
type Request struct {
	rec   RequestRecord
	steps []*RequestStep

	persistedStatus     *RequestStatus
	persistedStepNumber *int
	stepsReplaced       bool
	autoApprovalTouched bool
}

// OpenRequest opens a pending request on its first step.
func OpenRequest(in *OpenRequestInput, now time.Time) *Request {
	return buildRequest(in, RequestStatusPending, nil, now)
}

// OpenApprovedRequest opens a request auto-approval already approved: every step is completed.
func OpenApprovedRequest(in *OpenRequestInput, now time.Time) *Request {
	return buildRequest(in, RequestStatusApproved, &now, now)
}

// OpenRequestForRevision opens a request whose reviews can be revised until it is merged.
func OpenRequestForRevision(in *OpenRequestInput, now time.Time) *Request {
	return buildRequest(in, RequestStatusOpen, nil, now)
}

// OpenPreApprovedRequest records a request that needed no review: approved, with no steps.
func OpenPreApprovedRequest(in *OpenRequestInput, now time.Time) *Request {
	input := *in
	input.Policy.Steps = nil
	return buildRequest(&input, RequestStatusApproved, nil, now)
}

func buildRequest(in *OpenRequestInput, status RequestStatus, autoApprovedAt *time.Time, now time.Time) *Request {
	id := uuid.NewString()
	steps := make([]*RequestStep, 0, len(in.Policy.Steps))
	for index, step := range in.Policy.Steps {
		stepNumber := index + 1
		switch {
		case status == RequestStatusApproved:
			steps = append(steps, newRequestStep(id, step, stepNumber, StepStatusCompleted, &now, &now))
		case stepNumber == 1:
			steps = append(steps, newRequestStep(id, step, stepNumber, StepStatusInProgress, &now, nil))
		default:
			steps = append(steps, newRequestStep(id, step, stepNumber, StepStatusPending, nil, nil))
		}
	}
	policyID := in.Policy.ID
	return &Request{
		rec: RequestRecord{
			ID:                   id,
			ProjectID:            in.ProjectID,
			OrganizationID:       in.OrganizationID,
			PolicyID:             &policyID,
			Type:                 in.Policy.Type,
			Status:               status,
			Requester:            in.Requester,
			Justification:        in.Justification,
			CurrentStep:          1,
			Payload:              in.Payload,
			ExpiresAt:            in.ExpiresAt,
			ScopeType:            in.Policy.ScopeType,
			ScopeID:              in.Policy.ScopeID,
			AutoApprovedAt:       autoApprovedAt,
			AutoApprovalEvidence: in.AutoApprovalEvidence,
			CreatedAt:            now,
			UpdatedAt:            now,
		},
		steps: steps,
	}
}

// RestoreRequest trusts stored data.
func RestoreRequest(record *RequestRecord) *Request {
	rec := *record
	steps := make([]*RequestStep, len(rec.Steps))
	for i := range rec.Steps {
		steps[i] = restoreRequestStep(&rec.Steps[i])
	}
	status, stepNumber := rec.Status, rec.CurrentStep
	rec.Steps = nil
	return &Request{rec: rec, steps: steps, persistedStatus: &status, persistedStepNumber: &stepNumber}
}

// Record returns a copy of the request's data, steps included.
func (r *Request) Record() RequestRecord {
	rec := r.rec
	rec.Steps = make([]RequestStepRecord, len(r.steps))
	for i, step := range r.steps {
		rec.Steps[i] = step.Record()
	}
	return rec
}

func (r *Request) ID() string                            { return r.rec.ID }
func (r *Request) ProjectID() string                     { return r.rec.ProjectID }
func (r *Request) OrganizationID() string                { return r.rec.OrganizationID }
func (r *Request) PolicyID() *string                     { return r.rec.PolicyID }
func (r *Request) Type() string                          { return r.rec.Type }
func (r *Request) Status() RequestStatus                 { return r.rec.Status }
func (r *Request) Requester() Requester                  { return r.rec.Requester }
func (r *Request) Justification() *string                { return r.rec.Justification }
func (r *Request) Payload() json.RawMessage              { return r.rec.Payload }
func (r *Request) ExpiresAt() *time.Time                 { return r.rec.ExpiresAt }
func (r *Request) ScopeType() *string                    { return r.rec.ScopeType }
func (r *Request) ScopeID() *string                      { return r.rec.ScopeID }
func (r *Request) CurrentStepNumber() int                { return r.rec.CurrentStep }
func (r *Request) AutoApprovedAt() *time.Time            { return r.rec.AutoApprovedAt }
func (r *Request) AutoApprovalEvidence() json.RawMessage { return r.rec.AutoApprovalEvidence }
func (r *Request) IsOfType(requestType string) bool      { return r.rec.Type == requestType }
func (r *Request) IsPending() bool                       { return r.rec.Status == RequestStatusPending }
func (r *Request) IsOpen() bool                          { return r.rec.Status == RequestStatusOpen }

// PersistedStatus is the status the request was loaded with; nil for a request not yet stored.
func (r *Request) PersistedStatus() *RequestStatus { return r.persistedStatus }
func (r *Request) IsNew() bool                     { return r.persistedStatus == nil }
func (r *Request) StatusChanged() bool {
	return r.persistedStatus == nil || *r.persistedStatus != r.rec.Status
}
func (r *Request) HasAutoApprovalChanged() bool { return r.autoApprovalTouched }
func (r *Request) HasReplacedSteps() bool       { return r.stepsReplaced }

// RowChanged reports whether anything on the request row itself differs from what was loaded.
func (r *Request) RowChanged() bool {
	stepMoved := r.persistedStepNumber == nil || *r.persistedStepNumber != r.rec.CurrentStep
	return r.StatusChanged() || stepMoved || r.autoApprovalTouched
}

func (r *Request) ReviewMode() ReviewMode {
	if r.rec.Status == RequestStatusOpen || r.rec.Status == RequestStatusClosed {
		return ReviewModeRevisable
	}
	return ReviewModeFinal
}

func (r *Request) IsExpired(now time.Time) bool {
	return r.rec.ExpiresAt != nil && r.rec.ExpiresAt.Before(now)
}

// IsRequestedBy reports whether the actor, in this organization, opened the request.
func (r *Request) IsRequestedBy(actorID, orgID string, isMachineIdentity bool) bool {
	return strings.EqualFold(r.rec.OrganizationID, orgID) && r.rec.Requester.Is(actorID, isMachineIdentity)
}

// Steps returns the request's steps in step order.
func (r *Request) Steps() []RequestStepRecord { return r.Record().Steps }

func (r *Request) currentStep() *RequestStep {
	for _, step := range r.steps {
		if step.rec.StepNumber == r.rec.CurrentStep {
			return step
		}
	}
	return nil
}

func (r *Request) stepInProgress() (*RequestStep, error) {
	step := r.currentStep()
	if step == nil {
		return nil, errutil.BadRequest("Current step not found")
	}
	return step, nil
}

// CurrentStepNamesApprover reports whether the identity may decide the step in progress.
func (r *Request) CurrentStepNamesApprover(identity ApproverIdentity) bool {
	step := r.currentStep()
	return step != nil && step.NamesApprover(identity)
}

func (r *Request) AssertCurrentStepNamesApprover(identity ApproverIdentity) error {
	step, err := r.stepInProgress()
	if err != nil {
		return err
	}
	return step.assertNamesApprover(identity)
}

func (r *Request) AssertHasCurrentStep() error {
	_, err := r.stepInProgress()
	return err
}

func (r *Request) CurrentStepHasDecisionFrom(userID string) bool {
	step := r.currentStep()
	return step != nil && step.HasDecisionFrom(userID)
}

// CurrentStepApprovers lists the approvers of the step in progress.
func (r *Request) CurrentStepApprovers() []Approver {
	step := r.currentStep()
	if step == nil {
		return []Approver{}
	}
	return step.Approvers()
}

func (r *Request) NamesApprover(identity ApproverIdentity) bool {
	for _, step := range r.steps {
		if step.NamesApprover(identity) {
			return true
		}
	}
	return false
}

func (r *Request) AllApprovers() []Approver {
	all := []Approver{}
	for _, step := range r.steps {
		all = append(all, step.rec.Approvers...)
	}
	return all
}

func (r *Request) FirstStepApprovers() []Approver {
	if len(r.steps) == 0 {
		return []Approver{}
	}
	return r.steps[0].Approvers()
}

// BypassedApproverCount is how many distinct approvers a break-glass skipped.
func (r *Request) BypassedApproverCount() int { return distinctApproverCount(r.AllApprovers()) }

func (r *Request) AssertPending() error {
	if !r.IsPending() {
		return errutil.BadRequest(msgNotPending)
	}
	return nil
}

// AssertDecidable refuses a request that is not pending or is past its expiry.
func (r *Request) AssertDecidable(now time.Time) error {
	if err := r.AssertPending(); err != nil {
		return err
	}
	if r.IsExpired(now) {
		return errutil.BadRequest(msgExpired)
	}
	return nil
}

// CompletesWithNextApproval reports whether one more approval on the step in progress approves the request.
func (r *Request) CompletesWithNextApproval() (bool, error) {
	step, err := r.stepInProgress()
	if err != nil {
		return false, err
	}
	for _, candidate := range r.steps {
		if candidate.rec.StepNumber > step.rec.StepNumber {
			return false, nil
		}
	}
	return step.completesWithNextApproval(), nil
}

// Approve records the identity's approval on the step in progress and advances the request when the step is full.
func (r *Request) Approve(identity ApproverIdentity, comment *string, now time.Time) (ReviewOutcome, error) {
	if err := r.AssertPending(); err != nil {
		return ReviewOutcome{}, err
	}
	step, err := r.stepInProgress()
	if err != nil {
		return ReviewOutcome{}, err
	}
	if err := step.assertNamesApprover(identity); err != nil {
		return ReviewOutcome{}, err
	}
	completesStep, err := step.recordApproval(identity.UserID(), comment, now)
	if err != nil {
		return ReviewOutcome{}, err
	}
	if !completesStep {
		return ReviewOutcome{Kind: ReviewRecorded}, nil
	}
	step.complete(now)
	for _, next := range r.steps {
		if next.rec.StepNumber == step.rec.StepNumber+1 {
			r.rec.CurrentStep++
			next.start(now)
			return ReviewOutcome{Kind: ReviewStepAdvanced, ApproversToNotify: next.Approvers()}, nil
		}
	}
	r.rec.Status = RequestStatusApproved
	return ReviewOutcome{Kind: ReviewApproved}, nil
}

// Reject records the identity's rejection, which ends the request.
func (r *Request) Reject(identity ApproverIdentity, comment *string, now time.Time) (ReviewOutcome, error) {
	if err := r.AssertPending(); err != nil {
		return ReviewOutcome{}, err
	}
	step, err := r.stepInProgress()
	if err != nil {
		return ReviewOutcome{}, err
	}
	if err := step.assertNamesApprover(identity); err != nil {
		return ReviewOutcome{}, err
	}
	if err := step.recordRejection(identity.UserID(), comment, now); err != nil {
		return ReviewOutcome{}, err
	}
	r.rec.Status = RequestStatusRejected
	return ReviewOutcome{Kind: ReviewRejected}, nil
}

// RejectAsRequester lets the user who opened the request reject it themselves.
func (r *Request) RejectAsRequester(userID string, comment *string, now time.Time) (ReviewOutcome, error) {
	if err := r.AssertPending(); err != nil {
		return ReviewOutcome{}, err
	}
	if r.rec.Requester.UserID == nil || *r.rec.Requester.UserID != userID {
		return ReviewOutcome{}, errutil.Forbidden("You are not an eligible approver for this step")
	}
	step, err := r.stepInProgress()
	if err != nil {
		return ReviewOutcome{}, err
	}
	if err := step.recordRejection(userID, comment, now); err != nil {
		return ReviewOutcome{}, err
	}
	r.rec.Status = RequestStatusRejected
	return ReviewOutcome{Kind: ReviewRejected}, nil
}

// Review records or revises a reviewer's decision on an open (revisable) request. A rejection withdraws an
// earlier auto-approval.
func (r *Request) Review(userID string, decision Decision, comment *string, now time.Time) (StepDecision, error) {
	if !r.IsOpen() {
		return StepDecision{}, errutil.BadRequest(msgNotOpen)
	}
	step, err := r.stepInProgress()
	if err != nil {
		return StepDecision{}, err
	}
	recorded := step.reviseDecision(userID, decision, comment, now)
	if decision == DecisionRejected && r.rec.AutoApprovedAt != nil {
		r.rec.AutoApprovedAt = nil
		r.autoApprovalTouched = true
	}
	return recorded, nil
}

func (r *Request) HasRejection() bool {
	for _, step := range r.steps {
		if step.hasRejection() {
			return true
		}
	}
	return false
}

// ReviewShortfall returns the first step lacking approvals from approvers who are still eligible
// (liveApprovers: step id → user ids), or nil when the request can merge. An auto-approved request needs none.
func (r *Request) ReviewShortfall(liveApprovers map[string]map[string]struct{}) *ReviewShortfall {
	if r.rec.AutoApprovedAt != nil {
		return nil
	}
	for _, step := range r.steps {
		approved := step.approvalCountAmong(liveApprovers[step.rec.ID])
		if approved < step.rec.RequiredApprovals {
			return &ReviewShortfall{StepNumber: step.rec.StepNumber, RequiredApprovals: step.rec.RequiredApprovals, ApprovedCount: approved}
		}
	}
	return nil
}

func (r *Request) Merge() error {
	if !r.IsOpen() {
		return errutil.BadRequest("You can only merge open approval requests")
	}
	r.rec.Status = RequestStatusClosed
	return nil
}

func (r *Request) Close() error {
	if !r.IsOpen() {
		return errutil.BadRequest("Approval request is already closed")
	}
	r.rec.Status = RequestStatusClosed
	return nil
}

func (r *Request) Reopen() error {
	if r.rec.Status != RequestStatusClosed {
		return errutil.BadRequest("Approval request is already open")
	}
	r.rec.Status = RequestStatusOpen
	return nil
}

// RecordAutoApproval stores the auto-approval evaluation; approved is true when a rule approved the request.
func (r *Request) RecordAutoApproval(evidence json.RawMessage, approved bool, now time.Time) error {
	if !r.IsOpen() {
		return errutil.BadRequest("Only open approval requests can be auto-approved")
	}
	r.rec.AutoApprovalEvidence = evidence
	if approved {
		r.rec.AutoApprovedAt = &now
	}
	r.autoApprovalTouched = true
	return nil
}

// ResnapshotSteps replaces a pending request's steps with the policy's current ones and restarts review.
func (r *Request) ResnapshotSteps(policySteps []PolicyStep, now time.Time) error {
	if err := r.AssertPending(); err != nil {
		return err
	}
	steps := make([]*RequestStep, 0, len(policySteps))
	for index, step := range policySteps {
		if index == 0 {
			steps = append(steps, newRequestStep(r.rec.ID, step, 1, StepStatusInProgress, &now, nil))
			continue
		}
		steps = append(steps, newRequestStep(r.rec.ID, step, index+1, StepStatusPending, nil, nil))
	}
	r.steps = steps
	r.rec.CurrentStep = 1
	r.stepsReplaced = true
	return nil
}

// Bypass approves the request without its reviews (break-glass), recording the bypasser on the current step.
func (r *Request) Bypass(userID string, now time.Time) error {
	if err := r.AssertPending(); err != nil {
		return err
	}
	for _, step := range r.steps {
		step.complete(now)
	}
	if step := r.currentStep(); step != nil {
		step.recordBypass(userID, now)
	}
	r.rec.Status = RequestStatusApproved
	return nil
}

func (r *Request) Cancel() error {
	if err := r.AssertPending(); err != nil {
		return err
	}
	r.rec.Status = RequestStatusCancelled
	return nil
}

// CloseByDelegate applies the decision a delegated approval system made.
func (r *Request) CloseByDelegate(approved bool) error {
	if err := r.AssertPending(); err != nil {
		return err
	}
	if approved {
		r.rec.Status = RequestStatusApproved
	} else {
		r.rec.Status = RequestStatusRejected
	}
	return nil
}

// Withdraw cancels a pending or approved request on behalf of the product that opened it.
func (r *Request) Withdraw() error {
	if r.rec.Status != RequestStatusPending && r.rec.Status != RequestStatusApproved {
		return errutil.BadRequest("Only a pending or approved request can be withdrawn")
	}
	r.rec.Status = RequestStatusCancelled
	return nil
}

// Expire moves a pending request past its expiry to expired.
func (r *Request) Expire(now time.Time) error {
	if !r.IsPending() || !r.IsExpired(now) {
		return errutil.Conflict("Only a pending request past its expiry can expire")
	}
	r.rec.Status = RequestStatusExpired
	return nil
}
