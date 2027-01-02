package models

import (
	"encoding/json"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

// envelopeVersion is the version written around a policy's conditions and constraints and a request's payload.
const envelopeVersion = 1

// PolicyRecord is a policy as stored. Conditions and Constraints are the bare values; stores wrap them in the
// {version, conditions|constraints} envelope the columns hold.
type PolicyRecord struct {
	ID                         string
	ProjectID                  string
	OrganizationID             string
	Type                       string
	Name                       string
	IsActive                   *bool
	MaxRequestTTL              *string
	Conditions                 json.RawMessage
	Constraints                json.RawMessage
	BypassForMachineIdentities bool
	EnforcementLevel           EnforcementLevel
	ScopeType                  *string
	ScopeID                    *string
	CreatedAt                  time.Time
	UpdatedAt                  time.Time
	Steps                      []PolicyStep
	Bypassers                  []Approver
}

// NewPolicyInput is what creating a policy takes.
type NewPolicyInput struct {
	ProjectID                  string
	OrganizationID             string
	Type                       string
	Name                       string
	MaxRequestTTL              *string
	Conditions                 json.RawMessage
	Constraints                json.RawMessage
	Steps                      []PolicyStep
	Bypassers                  []Approver
	BypassForMachineIdentities bool
	EnforcementLevel           EnforcementLevel
	ScopeType                  *string
	ScopeID                    *string
}

// PolicyChanges says which parts of a policy an edit touched, so a store writes only those.
type PolicyChanges struct {
	Row       bool
	Steps     bool
	Bypassers bool
}

// PolicyEdit lists the fields to change; a nil field is left alone. MaxRequestTTL distinguishes "clear it"
// (ClearMaxRequestTTL) from "leave it" (both unset).
type PolicyEdit struct {
	Name                       *string
	MaxRequestTTL              *string
	ClearMaxRequestTTL         bool
	Conditions                 json.RawMessage
	Constraints                json.RawMessage
	BypassForMachineIdentities *bool
	EnforcementLevel           *EnforcementLevel
	Steps                      *[]PolicyStep
	Bypassers                  *[]Approver
}

// Policy is an approval policy: what it gates (type, scope, conditions), who reviews (steps), and how strictly
// (enforcement level, bypassers).
type Policy struct {
	rec     PolicyRecord
	changes PolicyChanges
}

// NewPolicy builds a policy, refusing steps that can never collect their required approvals.
func NewPolicy(in NewPolicyInput, now time.Time) (*Policy, error) {
	if err := AssertStepsCanComplete(in.Steps); err != nil {
		return nil, err
	}
	active := true
	level := in.EnforcementLevel
	if level == "" {
		level = EnforcementHard
	}
	return RestorePolicy(PolicyRecord{
		ID:                         uuid.NewString(),
		ProjectID:                  in.ProjectID,
		OrganizationID:             in.OrganizationID,
		Type:                       in.Type,
		Name:                       in.Name,
		IsActive:                   &active,
		MaxRequestTTL:              in.MaxRequestTTL,
		Conditions:                 in.Conditions,
		Constraints:                in.Constraints,
		BypassForMachineIdentities: in.BypassForMachineIdentities,
		EnforcementLevel:           level,
		ScopeType:                  in.ScopeType,
		ScopeID:                    in.ScopeID,
		CreatedAt:                  now,
		UpdatedAt:                  now,
		Steps:                      in.Steps,
		Bypassers:                  in.Bypassers,
	}), nil
}

// RestorePolicy trusts stored data.
func RestorePolicy(rec PolicyRecord) *Policy {
	rec.Steps = cloneSteps(rec.Steps)
	rec.Bypassers = append([]Approver{}, rec.Bypassers...)
	return &Policy{rec: rec}
}

// Record returns a copy of the policy's data.
func (p *Policy) Record() PolicyRecord {
	rec := p.rec
	rec.Steps = cloneSteps(p.rec.Steps)
	rec.Bypassers = append([]Approver{}, p.rec.Bypassers...)
	return rec
}

func (p *Policy) ID() string                         { return p.rec.ID }
func (p *Policy) ProjectID() string                  { return p.rec.ProjectID }
func (p *Policy) OrganizationID() string             { return p.rec.OrganizationID }
func (p *Policy) Type() string                       { return p.rec.Type }
func (p *Policy) Name() string                       { return p.rec.Name }
func (p *Policy) MaxRequestTTL() *string             { return p.rec.MaxRequestTTL }
func (p *Policy) Conditions() json.RawMessage        { return p.rec.Conditions }
func (p *Policy) Constraints() json.RawMessage       { return p.rec.Constraints }
func (p *Policy) EnforcementLevel() EnforcementLevel { return p.rec.EnforcementLevel }
func (p *Policy) BypassForMachineIdentities() bool   { return p.rec.BypassForMachineIdentities }
func (p *Policy) ScopeType() *string                 { return p.rec.ScopeType }
func (p *Policy) ScopeID() *string                   { return p.rec.ScopeID }
func (p *Policy) UpdatedAt() time.Time               { return p.rec.UpdatedAt }
func (p *Policy) Steps() []PolicyStep                { return cloneSteps(p.rec.Steps) }
func (p *Policy) Bypassers() []Approver              { return append([]Approver{}, p.rec.Bypassers...) }
func (p *Policy) IsOfType(policyType string) bool    { return p.rec.Type == policyType }
func (p *Policy) IsActive() bool                     { return p.rec.IsActive != nil && *p.rec.IsActive }

func (p *Policy) HasApprovers() bool {
	for _, step := range p.rec.Steps {
		if step.HasApprovers() {
			return true
		}
	}
	return false
}

// AllApprovers lists every step's approvers, in step order.
func (p *Policy) AllApprovers() []Approver {
	all := []Approver{}
	for _, step := range p.rec.Steps {
		all = append(all, step.Approvers...)
	}
	return all
}

// Edit applies the changes and remembers which parts they touched.
func (p *Policy) Edit(edit PolicyEdit) error {
	if edit.Steps != nil {
		if err := AssertStepsCanComplete(*edit.Steps); err != nil {
			return err
		}
	}
	if edit.Name != nil {
		p.changes.Row = true
		p.rec.Name = *edit.Name
	}
	if edit.MaxRequestTTL != nil || edit.ClearMaxRequestTTL {
		p.changes.Row = true
		p.rec.MaxRequestTTL = edit.MaxRequestTTL
	}
	if edit.Conditions != nil {
		p.changes.Row = true
		p.rec.Conditions = edit.Conditions
	}
	if edit.Constraints != nil {
		p.changes.Row = true
		p.rec.Constraints = edit.Constraints
	}
	if edit.BypassForMachineIdentities != nil {
		p.changes.Row = true
		p.rec.BypassForMachineIdentities = *edit.BypassForMachineIdentities
	}
	if edit.EnforcementLevel != nil {
		p.changes.Row = true
		p.rec.EnforcementLevel = *edit.EnforcementLevel
	}
	if edit.Steps != nil {
		p.changes.Steps = true
		p.rec.Steps = cloneSteps(*edit.Steps)
	}
	if edit.Bypassers != nil {
		p.changes.Bypassers = true
		p.rec.Bypassers = append([]Approver{}, (*edit.Bypassers)...)
	}
	return nil
}

// PendingChanges reports what Edit touched since the policy was loaded.
func (p *Policy) PendingChanges() PolicyChanges { return p.changes }

// ResolveExpiry turns a requested duration ("4h") into an expiry, refusing one longer than the policy allows.
// An empty duration means the request does not expire.
func (p *Policy) ResolveExpiry(requestDuration string, now time.Time) (*time.Time, error) {
	if requestDuration == "" {
		return nil, nil
	}
	ttl, ok := ParseDuration(requestDuration)
	if !ok {
		return nil, errutil.BadRequest("Invalid request duration")
	}
	if p.rec.MaxRequestTTL != nil && *p.rec.MaxRequestTTL != "" {
		if maxTTL, ok := ParseDuration(*p.rec.MaxRequestTTL); ok && ttl > maxTTL {
			return nil, errutil.BadRequest("Expiration time exceeds the maximum allowed TTL of %s", *p.rec.MaxRequestTTL)
		}
	}
	expiry := now.Add(ttl)
	return &expiry, nil
}

// AllowsBypassBy reports whether the identity may break glass: only on a soft policy, and only when the policy
// names no bypassers or names this identity.
func (p *Policy) AllowsBypassBy(identity ApproverIdentity) bool {
	if p.rec.EnforcementLevel != EnforcementSoft {
		return false
	}
	if len(p.rec.Bypassers) == 0 {
		return true
	}
	return identity.IsNamedIn(p.rec.Bypassers)
}

func (p *Policy) NamesBypasser(identity ApproverIdentity) bool {
	return identity.IsNamedIn(p.rec.Bypassers)
}

// IsUnchangedSince reports whether the policy still carries the updatedAt a caller read earlier.
func (p *Policy) IsUnchangedSince(updatedAt time.Time) bool {
	return p.rec.UpdatedAt.Equal(updatedAt)
}

func cloneSteps(steps []PolicyStep) []PolicyStep {
	out := make([]PolicyStep, len(steps))
	for i, step := range steps {
		out[i] = step
		out[i].Approvers = append([]Approver{}, step.Approvers...)
	}
	return out
}
