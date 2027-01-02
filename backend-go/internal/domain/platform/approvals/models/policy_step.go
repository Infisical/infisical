package models

import (
	"fmt"

	"github.com/infisical/api/internal/platform/errutil"
)

// PolicyStep is one stage of review on a policy: who may approve and how many of them must.
type PolicyStep struct {
	Name              *string
	RequiredApprovals int
	NotifyApprovers   *bool
	Approvers         []Approver
}

func (s PolicyStep) HasApprovers() bool { return len(s.Approvers) > 0 }

type StepShortfallKind string

const (
	ShortfallNoApprovers     StepShortfallKind = "no-approvers"
	ShortfallTooFewApprovers StepShortfallKind = "too-few-approvers"
)

// StepShortfall says why a step can never collect its required approvals.
type StepShortfall struct {
	Kind              StepShortfallKind
	RequiredApprovals int
	ApproverCount     int
}

// ShortfallOf returns nil when approverCount approvers can satisfy requiredApprovals.
func ShortfallOf(requiredApprovals, approverCount int) *StepShortfall {
	if approverCount == 0 {
		return &StepShortfall{Kind: ShortfallNoApprovers, RequiredApprovals: requiredApprovals, ApproverCount: 0}
	}
	if requiredApprovals > approverCount {
		return &StepShortfall{Kind: ShortfallTooFewApprovers, RequiredApprovals: requiredApprovals, ApproverCount: approverCount}
	}
	return nil
}

// FormatApproverCount words a count as "1 approver" / "2 approvers".
func FormatApproverCount(count int) string {
	if count == 1 {
		return "1 approver"
	}
	return fmt.Sprintf("%d approvers", count)
}

// AssertStepsCanComplete refuses steps that name too few people to ever pass. A step naming a group is not
// judged, since the group's size is not known here.
func AssertStepsCanComplete(steps []PolicyStep) error {
	for index, step := range steps {
		if hasGroup(step.Approvers) {
			continue
		}
		shortfall := ShortfallOf(step.RequiredApprovals, distinctApproverCount(step.Approvers))
		if shortfall == nil {
			continue
		}
		switch shortfall.Kind {
		case ShortfallNoApprovers:
			return errutil.BadRequest("Step %d has no approvers. Add at least one approver to the step.", index+1)
		case ShortfallTooFewApprovers:
			return errutil.BadRequest(
				"Step %d requires %d approvals but only has %s. Add approvers to the step or lower its required approvals.",
				index+1, shortfall.RequiredApprovals, FormatApproverCount(shortfall.ApproverCount))
		}
	}
	return nil
}

func hasGroup(approvers []Approver) bool {
	for _, a := range approvers {
		if a.IsGroup() {
			return true
		}
	}
	return false
}
