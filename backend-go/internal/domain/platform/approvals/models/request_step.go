package models

import (
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

// StepDecision is one reviewer's recorded decision on a request step.
type StepDecision struct {
	ID             string
	StepID         string
	ApproverUserID string
	Decision       Decision
	Comment        *string
	CreatedAt      *time.Time
}

// RequestStepRecord is a request step as stored, with its approvers and decisions.
type RequestStepRecord struct {
	ID                string
	RequestID         string
	StepNumber        int
	Name              *string
	Status            StepStatus
	RequiredApprovals int
	NotifyApprovers   bool
	StartedAt         *time.Time
	CompletedAt       *time.Time
	Approvers         []Approver
	Approvals         []StepDecision
}

// RequestStep is a request's copy of a policy step, taken when the request opened, plus the decisions made on it.
type RequestStep struct {
	rec RequestStepRecord
}

func newRequestStep(requestID string, step PolicyStep, stepNumber int, status StepStatus, startedAt, completedAt *time.Time) *RequestStep {
	notify := step.NotifyApprovers != nil && *step.NotifyApprovers
	return &RequestStep{rec: RequestStepRecord{
		ID:                uuid.NewString(),
		RequestID:         requestID,
		StepNumber:        stepNumber,
		Name:              step.Name,
		Status:            status,
		RequiredApprovals: step.RequiredApprovals,
		NotifyApprovers:   notify,
		StartedAt:         startedAt,
		CompletedAt:       completedAt,
		Approvers:         append([]Approver{}, step.Approvers...),
		Approvals:         []StepDecision{},
	}}
}

func restoreRequestStep(record *RequestStepRecord) *RequestStep {
	rec := *record
	rec.Approvers = append([]Approver{}, rec.Approvers...)
	rec.Approvals = append([]StepDecision{}, rec.Approvals...)
	return &RequestStep{rec: rec}
}

// Record returns a copy of the step's data.
func (s *RequestStep) Record() RequestStepRecord {
	rec := s.rec
	rec.Approvers = append([]Approver{}, s.rec.Approvers...)
	rec.Approvals = append([]StepDecision{}, s.rec.Approvals...)
	return rec
}

func (s *RequestStep) ID() string            { return s.rec.ID }
func (s *RequestStep) StepNumber() int       { return s.rec.StepNumber }
func (s *RequestStep) Approvers() []Approver { return append([]Approver{}, s.rec.Approvers...) }

func (s *RequestStep) NamesApprover(identity ApproverIdentity) bool {
	return identity.IsNamedIn(s.rec.Approvers)
}

func (s *RequestStep) assertNamesApprover(identity ApproverIdentity) error {
	if !s.NamesApprover(identity) {
		return errutil.Forbidden("You are not an eligible approver for this step")
	}
	return nil
}

func (s *RequestStep) HasDecisionFrom(userID string) bool {
	for _, d := range s.rec.Approvals {
		if d.ApproverUserID == userID {
			return true
		}
	}
	return false
}

func (s *RequestStep) hasApprovalFrom(userID string) bool {
	for _, d := range s.rec.Approvals {
		if d.ApproverUserID == userID && d.Decision == DecisionApproved {
			return true
		}
	}
	return false
}

func (s *RequestStep) completesWithNextApproval() bool {
	return len(s.rec.Approvals)+1 >= s.rec.RequiredApprovals
}

func (s *RequestStep) recordApproval(userID string, comment *string, now time.Time) (completesStep bool, err error) {
	if s.HasDecisionFrom(userID) {
		return false, errutil.BadRequest("You have already approved this request")
	}
	s.record(userID, DecisionApproved, comment, now)
	return len(s.rec.Approvals) >= s.rec.RequiredApprovals, nil
}

func (s *RequestStep) recordRejection(userID string, comment *string, now time.Time) error {
	if s.HasDecisionFrom(userID) {
		return errutil.BadRequest("You have already approved this request")
	}
	s.record(userID, DecisionRejected, comment, now)
	return nil
}

// reviseDecision records the user's decision, replacing the one they made before (revisable review).
func (s *RequestStep) reviseDecision(userID string, decision Decision, comment *string, now time.Time) StepDecision {
	for i := range s.rec.Approvals {
		if s.rec.Approvals[i].ApproverUserID == userID {
			s.rec.Approvals[i].Decision = decision
			s.rec.Approvals[i].Comment = comment
			return s.rec.Approvals[i]
		}
	}
	s.record(userID, decision, comment, now)
	return s.rec.Approvals[len(s.rec.Approvals)-1]
}

func (s *RequestStep) hasRejection() bool {
	for _, d := range s.rec.Approvals {
		if d.Decision == DecisionRejected {
			return true
		}
	}
	return false
}

// approvalCountAmong counts distinct approving users who are still eligible.
func (s *RequestStep) approvalCountAmong(eligibleUserIDs map[string]struct{}) int {
	seen := map[string]struct{}{}
	for _, d := range s.rec.Approvals {
		if d.Decision != DecisionApproved {
			continue
		}
		if _, ok := eligibleUserIDs[d.ApproverUserID]; ok {
			seen[d.ApproverUserID] = struct{}{}
		}
	}
	return len(seen)
}

func (s *RequestStep) recordBypass(userID string, now time.Time) {
	if s.hasApprovalFrom(userID) {
		return
	}
	s.record(userID, DecisionApproved, nil, now)
}

func (s *RequestStep) start(now time.Time) {
	s.rec.Status = StepStatusInProgress
	s.rec.StartedAt = &now
}

func (s *RequestStep) complete(now time.Time) {
	s.rec.Status = StepStatusCompleted
	s.rec.CompletedAt = &now
}

func (s *RequestStep) record(userID string, decision Decision, comment *string, now time.Time) {
	s.rec.Approvals = append(s.rec.Approvals, StepDecision{
		ID:             uuid.NewString(),
		StepID:         s.rec.ID,
		ApproverUserID: userID,
		Decision:       decision,
		Comment:        comment,
		CreatedAt:      &now,
	})
}
