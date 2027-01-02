// Package models holds the secret access policy: the legacy access approval policy shape read from a
// secret-access policy of the shared approvals domain, its secret environments and its delegated approval.
package models

import (
	"encoding/json"
	"time"

	"github.com/google/uuid"
)

type ApproverType string

const (
	ApproverUser  ApproverType = "user"
	ApproverGroup ApproverType = "group"
)

// Approver is one user or group of a step; Name is the username and is set only for users.
type Approver struct {
	Type ApproverType
	ID   string
	Name *string
}

type Step struct {
	StepNumber        int
	RequiredApprovals int
	Approvers         []Approver
}

type Environment struct {
	ID   uuid.UUID
	Name string
	Slug string
}

type DelegatedApproval struct {
	Type         string
	ConnectionID string
}

type PolicyRecord struct {
	ID                         uuid.UUID
	Name                       string
	ProjectID                  string
	OrganizationID             uuid.UUID
	EnforcementLevel           string
	BypassForMachineIdentities *bool
	Constraints                json.RawMessage
	CreatedAt                  time.Time
	UpdatedAt                  time.Time
	SecretPath                 string
	Environments               []Environment
	Steps                      []Step
	Bypassers                  []Approver
	Delegated                  *DelegatedApproval
}

// Constraints are what a secret access policy asks of its requests. A stored value that does not parse reads
// as the defaults, as the TS DAL does.
type Constraints struct {
	AllowedSelfApprovals  bool    `json:"allowedSelfApprovals"`
	RequestExpirationTime *string `json:"requestExpirationTime"`
	MaxTimePeriod         *string `json:"maxTimePeriod"`
	RequireJustification  bool    `json:"requireJustification"`
}

func DefaultConstraints() Constraints { return Constraints{AllowedSelfApprovals: true} }

// Envelope is the versioned shape the approvals domain stores constraints in.
func (c Constraints) Envelope() json.RawMessage {
	out, _ := json.Marshal(map[string]any{"version": 1, "constraints": c})
	return out
}

func parseConstraints(raw json.RawMessage) Constraints {
	var stored struct {
		Version     *int                       `json:"version"`
		Constraints map[string]json.RawMessage `json:"constraints"`
	}
	if json.Unmarshal(raw, &stored) != nil || stored.Version == nil || *stored.Version != 1 || stored.Constraints == nil {
		return DefaultConstraints()
	}
	var out Constraints
	fields := stored.Constraints
	if json.Unmarshal(fields["allowedSelfApprovals"], &out.AllowedSelfApprovals) != nil ||
		json.Unmarshal(fields["requireJustification"], &out.RequireJustification) != nil {
		return DefaultConstraints()
	}
	if !optionalString(fields["requestExpirationTime"], &out.RequestExpirationTime) || !optionalString(fields["maxTimePeriod"], &out.MaxTimePeriod) {
		return DefaultConstraints()
	}
	return out
}

func optionalString(raw json.RawMessage, into **string) bool {
	if raw == nil {
		return true
	}
	return json.Unmarshal(raw, into) == nil
}

// Policy always governs at least one live environment; the store drops policies whose environments were all deleted.
type Policy struct {
	rec         PolicyRecord
	constraints Constraints
}

func Restore(rec PolicyRecord) *Policy {
	if len(rec.Environments) == 0 {
		panic("secret access policy without an environment")
	}
	return &Policy{rec: rec, constraints: parseConstraints(rec.Constraints)}
}

func (p *Policy) Record() PolicyRecord                  { return p.rec }
func (p *Policy) ID() uuid.UUID                         { return p.rec.ID }
func (p *Policy) Name() string                          { return p.rec.Name }
func (p *Policy) ProjectID() string                     { return p.rec.ProjectID }
func (p *Policy) SecretPath() string                    { return p.rec.SecretPath }
func (p *Policy) EnforcementLevel() string              { return p.rec.EnforcementLevel }
func (p *Policy) Environments() []Environment           { return p.rec.Environments }
func (p *Policy) Environment() Environment              { return p.rec.Environments[0] }
func (p *Policy) Constraints() Constraints              { return p.constraints }
func (p *Policy) DelegatedApproval() *DelegatedApproval { return p.rec.Delegated }

func (p *Policy) BypassForMachineIdentities() bool {
	return p.rec.BypassForMachineIdentities != nil && *p.rec.BypassForMachineIdentities
}

// Approvals is the first step's requirement, which is what the legacy single-step policy shows.
func (p *Policy) Approvals() int {
	if len(p.rec.Steps) == 0 {
		return 1
	}
	return p.rec.Steps[0].RequiredApprovals
}

// GovernsEnvironments reports whether the policy governs exactly the environments with these slugs.
func (p *Policy) GovernsEnvironments(slugs []string) bool {
	if len(slugs) != len(p.rec.Environments) {
		return false
	}
	current := map[string]bool{}
	for _, env := range p.rec.Environments {
		current[env.Slug] = true
	}
	for _, slug := range slugs {
		if !current[slug] {
			return false
		}
	}
	return true
}
