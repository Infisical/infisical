package models

import (
	"encoding/json"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

// ApprovalApprover is a user or group named on a step of a signer's approval policy.
type ApprovalApprover struct {
	Type string
	ID   string
}

// ApprovalStep is one review stage of a signer's approval policy.
type ApprovalStep struct {
	Name              *string
	RequiredApprovals int
	NotifyApprovers   *bool
	Approvers         []ApprovalApprover
}

// ApprovalPolicy is the approval policy that gates signing with a signer: its review steps and the limits an
// approval may grant.
type ApprovalPolicy struct {
	ID                uuid.UUID
	Steps             []ApprovalStep
	MaxSignings       *int
	MaxWindowDuration *string
}

// HasSteps reports whether signing needs an approval; a policy without steps approves nothing.
func (p *ApprovalPolicy) HasSteps() bool { return len(p.Steps) > 0 }

// RequireApprovalPolicy returns the signer's approval policy id, refusing a signer created without one.
func (s *Signer) RequireApprovalPolicy() (uuid.UUID, error) {
	if s.record.ApprovalPolicyID == nil {
		return uuid.Nil, errutil.BadRequest("Signer '%s' does not have an approval policy. Re-create the signer.", s.record.Name)
	}
	return *s.record.ApprovalPolicyID, nil
}

// RequestStatusFilter is the status a signer's request list filters by, as the UI names it.
type RequestStatusFilter string

const (
	RequestFilterPending  RequestStatusFilter = "pending"
	RequestFilterApproved RequestStatusFilter = "approved"
	RequestFilterExpired  RequestStatusFilter = "expired"
	RequestFilterRevoked  RequestStatusFilter = "revoked"
)

// ParseRequestStatusFilters reads a comma-separated status list, dropping unknown values.
func ParseRequestStatusFilters(raw string) []RequestStatusFilter {
	if raw == "" {
		return nil
	}
	var out []RequestStatusFilter
	for _, part := range splitTrim(raw) {
		switch f := RequestStatusFilter(part); f {
		case RequestFilterPending, RequestFilterApproved, RequestFilterExpired, RequestFilterRevoked:
			out = append(out, f)
		}
	}
	if out == nil {
		out = []RequestStatusFilter{}
	}
	return out
}

// AccessStatuses maps UI filters to the access statuses a request row reports; revoked covers cancelled and
// rejected requests.
func AccessStatuses(filters []RequestStatusFilter) []string {
	var out []string
	for _, f := range filters {
		switch f {
		case RequestFilterPending, RequestFilterApproved, RequestFilterExpired:
			out = append(out, string(f))
		case RequestFilterRevoked:
			out = append(out, "cancelled", "rejected")
		}
	}
	return out
}

// SignerRequest is a signing approval request on a signer, with what became of the access it granted.
type SignerRequest struct {
	ID                   uuid.UUID
	ProjectID            string
	OrganizationID       uuid.UUID
	PolicyID             *uuid.UUID
	RequesterID          *uuid.UUID
	RequesterName        string
	RequesterEmail       string
	Type                 string
	Status               string
	Justification        *string
	CurrentStep          int
	RequestData          json.RawMessage
	CreatedAt            time.Time
	UpdatedAt            time.Time
	MachineIdentityID    *uuid.UUID
	ScopeType            *string
	ScopeID              *uuid.UUID
	AutoApprovedAt       *time.Time
	AutoApprovalEvidence json.RawMessage
	GrantAttributes      json.RawMessage
	GrantExpiresAt       *time.Time
	GrantStatus          *string
	UsedSignings         int
	AccessStatus         string
	// ExpiresAt is the grant's expiry once granted, the request's while pending.
	ExpiresAt   *time.Time
	MaxSignings *int
}

func splitTrim(raw string) []string {
	parts := strings.Split(raw, ",")
	for i := range parts {
		parts[i] = strings.TrimSpace(parts[i])
	}
	return parts
}

// GrantOutcome is what the approval grant of a request says about the access it gave.
type GrantOutcome struct {
	Status    string
	ExpiresAt *time.Time
	RevokedAt *time.Time
}

// RequestAccessStatus is the status a signer's request list shows. An approved request stays approved in the
// approvals domain; its grant tells whether the access was revoked ("cancelled", the status the signer's own
// revoke sets) or ran out ("expired"). A grant revoked after its window ended counts as expired.
func RequestAccessStatus(requestStatus string, grant *GrantOutcome, now time.Time) string {
	if requestStatus != "approved" || grant == nil {
		return requestStatus
	}
	if grant.Status == "revoked" && (grant.ExpiresAt == nil || grant.RevokedAt == nil || grant.RevokedAt.Before(*grant.ExpiresAt)) {
		return "cancelled"
	}
	if grant.Status == "expired" || (grant.ExpiresAt != nil && !grant.ExpiresAt.After(now)) {
		return "expired"
	}
	return requestStatus
}

// AssertRequestRevocable refuses to revoke a signing request whose access already ended. A request that is no
// longer pending can be revoked only while one of its active grants is inside its window; revoking one whose
// access ended would rewrite its history from expired to revoked.
func AssertRequestRevocable(requestID, requestStatus string, activeGrantExpiries []*time.Time, now time.Time) error {
	if requestStatus == "pending" {
		return nil
	}
	if requestStatus == "approved" {
		for _, expiresAt := range activeGrantExpiries {
			if expiresAt == nil || expiresAt.After(now) {
				return nil
			}
		}
	}
	return errutil.BadRequest("Request '%s' has no signing access left to revoke. Its access already expired, was revoked, or was never approved.", requestID)
}

// PolicyStepInput is one step of a requested signer approval policy.
type PolicyStepInput struct {
	StepNumber        int
	Name              *string
	RequiredApprovals int
	ApproverUserIDs   []uuid.UUID
	ApproverGroupIDs  []uuid.UUID
}

// PolicyChange replaces a signer's approval policy steps and limits.
type PolicyChange struct {
	Steps             []PolicyStepInput
	MaxSignings       *int
	MaxWindowDuration *string
}

// maxDurationLength is the longest duration string the ms package parses; longer ones make it throw.
const maxDurationLength = 100

// AssertWindowParses refuses a window the duration parser rejects outright.
func (c *PolicyChange) AssertWindowParses() error {
	if w := c.MaxWindowDuration; w != nil && *w != "" && len(*w) > maxDurationLength {
		return errutil.BadRequest("Invalid maxWindowDuration '%s'.", *w)
	}
	return nil
}

func distinctIDs(steps []PolicyStepInput, pick func(PolicyStepInput) []uuid.UUID) []uuid.UUID {
	seen := map[uuid.UUID]bool{}
	var out []uuid.UUID
	for _, step := range steps {
		for _, id := range pick(step) {
			if !seen[id] {
				seen[id] = true
				out = append(out, id)
			}
		}
	}
	return out
}

func joinIDs(ids []uuid.UUID) string {
	parts := make([]string, 0, len(ids))
	for _, id := range ids {
		parts = append(parts, id.String())
	}
	return strings.Join(parts, ", ")
}

// AssertApproversEligible refuses approvers that are not direct signer members, or are auditors on the signer.
func (c *PolicyChange) AssertApproversEligible(members []Member) error {
	userRoles, groupRoles := map[uuid.UUID][]string{}, map[uuid.UUID][]string{}
	for _, m := range members {
		if m.ActorUserID != nil {
			userRoles[*m.ActorUserID] = append(userRoles[*m.ActorUserID], m.Role)
		}
		if m.ActorGroupID != nil {
			groupRoles[*m.ActorGroupID] = append(groupRoles[*m.ActorGroupID], m.Role)
		}
	}
	checks := []struct {
		ids                          []uuid.UUID
		roles                        map[uuid.UUID][]string
		missingMessage, auditMessage string
	}{
		{
			distinctIDs(c.Steps, func(s PolicyStepInput) []uuid.UUID { return s.ApproverUserIDs }), userRoles,
			"Approvers must already be signer members. Missing: %s.", "Auditors cannot be approvers. Found auditor users: %s.",
		},
		{
			distinctIDs(c.Steps, func(s PolicyStepInput) []uuid.UUID { return s.ApproverGroupIDs }), groupRoles,
			"Approver groups must already be signer members. Missing: %s.", "Auditor groups cannot be approvers. Found auditor groups: %s.",
		},
	}
	for _, check := range checks {
		var missing, auditors []uuid.UUID
		for _, id := range check.ids {
			roles, ok := check.roles[id]
			if !ok {
				missing = append(missing, id)
			} else if slices.Contains(roles, string(RoleAuditor)) {
				auditors = append(auditors, id)
			}
		}
		if len(missing) > 0 {
			return errutil.BadRequest(check.missingMessage, joinIDs(missing))
		}
		if len(auditors) > 0 {
			return errutil.BadRequest(check.auditMessage, joinIDs(auditors))
		}
	}
	return nil
}

// AssertStepsValid refuses a step without approvers or needing more approvals than it has approvers. A step with a
// group may ask for any number, since the group can grow.
func (c *PolicyChange) AssertStepsValid() error {
	for _, step := range c.Steps {
		users, groups := len(step.ApproverUserIDs), len(step.ApproverGroupIDs)
		if users+groups == 0 {
			return errutil.BadRequest("Step %d: at least one approver is required.", step.StepNumber)
		}
		if step.RequiredApprovals < 1 {
			return errutil.BadRequest("Step %d: requiredApprovals must be at least 1.", step.StepNumber)
		}
		if groups == 0 && step.RequiredApprovals > users {
			return errutil.BadRequest("Step %d: requiredApprovals (%d) can't exceed the number of approvers (%d). Add a group to allow more than the current user approvers.",
				step.StepNumber, step.RequiredApprovals, users)
		}
	}
	return nil
}

// PolicySteps are the steps to store, in step-number order. Approvers are not notified per step.
func (c *PolicyChange) PolicySteps() []ApprovalStep {
	ordered := slices.Clone(c.Steps)
	slices.SortStableFunc(ordered, func(a, b PolicyStepInput) int { return a.StepNumber - b.StepNumber })
	steps := make([]ApprovalStep, 0, len(ordered))
	notify := false
	for _, in := range ordered {
		step := ApprovalStep{RequiredApprovals: in.RequiredApprovals, NotifyApprovers: &notify, Approvers: []ApprovalApprover{}}
		if in.Name != nil {
			if name := strings.TrimSpace(*in.Name); name != "" {
				step.Name = &name
			}
		}
		for _, id := range in.ApproverUserIDs {
			step.Approvers = append(step.Approvers, ApprovalApprover{Type: "user", ID: id.String()})
		}
		for _, id := range in.ApproverGroupIDs {
			step.Approvers = append(step.Approvers, ApprovalApprover{Type: "group", ID: id.String()})
		}
		steps = append(steps, step)
	}
	return steps
}
