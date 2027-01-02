package models

import (
	"encoding/json"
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
