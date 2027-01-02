package models

import (
	"encoding/json"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"

	approvalsmodels "github.com/infisical/api/internal/domain/platform/approvals/models"
	"github.com/infisical/api/internal/platform/errutil"
)

// SigningScope narrows an approval to one signing situation. Every declared value must match at signing time;
// nil values are not restricted.
type SigningScope struct {
	Command                *string `json:"command,omitempty"`
	SigningApplication     *string `json:"signingApplication,omitempty"`
	SigningApplicationHash *string `json:"signingApplicationHash,omitempty"`
	Hostname               *string `json:"hostname,omitempty"`
	OsUsername             *string `json:"osUsername,omitempty"`
	IPAddress              *string `json:"ipAddress,omitempty"`
	DataHash               *string `json:"dataHash,omitempty"`
}

func (s *SigningScope) fields() []**string {
	return []**string{&s.Command, &s.SigningApplication, &s.SigningApplicationHash, &s.Hostname, &s.OsUsername, &s.IPAddress, &s.DataHash}
}

// Normalize trims the values, drops blank ones and strips credentials out of the command. It returns nil when
// nothing is declared.
func (s *SigningScope) Normalize() *SigningScope {
	if s == nil {
		return nil
	}
	out := *s
	declared := false
	for _, field := range out.fields() {
		if *field == nil {
			continue
		}
		value := strings.TrimSpace(**field)
		if value == "" {
			*field = nil
			continue
		}
		if field == &out.Command {
			value = RedactCommandCredentials(value)
		}
		*field = &value
		declared = true
	}
	if !declared {
		return nil
	}
	return &out
}

func (s *SigningScope) equal(other *SigningScope) bool {
	var a, b SigningScope
	if s != nil {
		a = *s
	}
	if other != nil {
		b = *other
	}
	left, right := a.fields(), b.fields()
	for i := range left {
		l, r := *left[i], *right[i]
		if (l == nil) != (r == nil) || (l != nil && *l != *r) {
			return false
		}
	}
	return true
}

// RequestedScope is the scope an operator asks for. IPAddressCleared is an explicit null for the address, which
// leaves signing unrestricted by address.
type RequestedScope struct {
	SigningScope
	IPAddressCleared bool
}

// Resolve fills in the address the request came from when a machine identity declares a scope without one.
func (r *RequestedScope) Resolve(isMachineIdentity bool, requestIP string) *SigningScope {
	if r == nil {
		return nil
	}
	scope := r.SigningScope
	switch {
	case r.IPAddressCleared:
		scope.IPAddress = nil
	case scope.IPAddress == nil && isMachineIdentity && requestIP != "":
		scope.IPAddress = &requestIP
	}
	return scope.Normalize()
}

// ParseSigningWindow reads a window duration the way the ms package does, in seconds.
func ParseSigningWindow(value string) (float64, bool) {
	d, ok := approvalsmodels.ParseDuration(value)
	return d.Seconds(), ok
}

// SigningLimits are what one approval may allow: a number of signatures, a signing window, or both.
type SigningLimits struct {
	Signings *int
	Window   *string
}

func positiveDuration(value string) (time.Duration, bool) {
	d, ok := approvalsmodels.ParseDuration(value)
	return d, ok && d > 0
}

// ResolveLimits checks the requested limits against the policy's caps and fills in a cap the request left out.
func (p *ApprovalPolicy) ResolveLimits(requested SigningLimits) (SigningLimits, error) {
	if requested.Signings != nil && *requested.Signings < 1 {
		return SigningLimits{}, errutil.BadRequest("requestedSignings must be at least 1.")
	}
	if p.MaxSignings != nil && requested.Signings != nil && *requested.Signings > *p.MaxSignings {
		return SigningLimits{}, errutil.BadRequest("Requested signatures (%d) exceed the policy limit of %d.", *requested.Signings, *p.MaxSignings)
	}
	var out SigningLimits
	if requested.Window != nil && *requested.Window != "" {
		requestedWindow, ok := positiveDuration(*requested.Window)
		if !ok {
			return SigningLimits{}, errutil.BadRequest("Invalid signing window duration '%s'. Use a duration such as '4h' or '30m'.", *requested.Window)
		}
		if p.MaxWindowDuration != nil && *p.MaxWindowDuration != "" {
			if allowed, ok := positiveDuration(*p.MaxWindowDuration); ok && requestedWindow > allowed {
				return SigningLimits{}, errutil.BadRequest("Requested signing window exceeds the policy maximum of %s.", *p.MaxWindowDuration)
			}
		}
		out.Window = requested.Window
	} else if p.MaxWindowDuration != nil && *p.MaxWindowDuration != "" {
		out.Window = p.MaxWindowDuration
	}
	out.Signings = requested.Signings
	if out.Signings == nil {
		out.Signings = p.MaxSignings
	}
	return out, nil
}

// AssertLimitsRequested refuses a request that asks for neither a number of signatures nor a window.
func AssertLimitsRequested(requested SigningLimits) error {
	if requested.Signings == nil && (requested.Window == nil || *requested.Window == "") {
		return errutil.BadRequest("Provide at least one of requestedSignings or requestedWindowDuration.")
	}
	return nil
}

// SigningRequestData is what a signing approval request asks for.
type SigningRequestData struct {
	SignerID                uuid.UUID     `json:"signerId"`
	SignerName              string        `json:"signerName"`
	ApprovalPolicyID        uuid.UUID     `json:"approvalPolicyId"`
	Justification           string        `json:"justification"`
	RequestedSignings       *int          `json:"requestedSignings,omitempty"`
	RequestedWindowDuration *string       `json:"requestedWindowDuration,omitempty"`
	Scope                   *SigningScope `json:"scope,omitempty"`
}

// NewSigningRequestData describes a request for the signer under its policy.
func NewSigningRequestData(signer *Signer, policyID uuid.UUID, justification string, limits SigningLimits, scope *SigningScope) SigningRequestData {
	return SigningRequestData{
		SignerID: signer.ID(), SignerName: signer.Name(), ApprovalPolicyID: policyID, Justification: justification,
		RequestedSignings: limits.Signings, RequestedWindowDuration: limits.Window, Scope: scope,
	}
}

// Requester names who a signing request is for.
type Requester struct {
	UserID     *uuid.UUID
	IdentityID *uuid.UUID
	Name       string
	Email      string
}

// RequesterFromDetails names a user or machine identity the way the approval inbox shows it: a user by full name,
// username or email, an identity by name, falling back to the id.
func RequesterFromDetails(ref MemberRef, details *MemberDetails) Requester {
	id := ref.ID
	r := Requester{Name: id.String()}
	if ref.Kind == MemberIdentity {
		r.IdentityID = &id
	} else {
		r.UserID = &id
	}
	if details == nil {
		return r
	}
	for _, name := range []*string{details.Name, details.Username, details.Email} {
		if name != nil && *name != "" {
			r.Name = *name
			break
		}
	}
	if ref.Kind != MemberIdentity && details.Email != nil {
		r.Email = *details.Email
	}
	return r
}

// SigningApproval is a signing approval request the approvals domain holds. Record is that domain's rendering of
// the request, which the API returns as is.
type SigningApproval struct {
	ID        uuid.UUID
	PolicyID  *uuid.UUID
	ScopeType *string
	ScopeID   *uuid.UUID
	Data      SigningRequestData
	Record    json.RawMessage
}

// FindDuplicateRequest returns the pending request that already asks for the same signer, policy, limits and scope,
// so a requester retrying does not open another one. Only scoped requests are matched.
func FindDuplicateRequest(pending []SigningApproval, want *SigningRequestData) *SigningApproval {
	for i := range pending {
		p := &pending[i]
		if p.PolicyID == nil || *p.PolicyID != want.ApprovalPolicyID || p.ScopeType == nil || *p.ScopeType != SignerApprovalScope ||
			p.ScopeID == nil || *p.ScopeID != want.SignerID || p.Data.Scope == nil {
			continue
		}
		if !equalOptional(p.Data.RequestedSignings, want.RequestedSignings) ||
			!equalOptional(p.Data.RequestedWindowDuration, want.RequestedWindowDuration) {
			continue
		}
		if p.Data.Scope.equal(want.Scope) {
			return p
		}
	}
	return nil
}

func equalOptional[T comparable](a, b *T) bool {
	return (a == nil) == (b == nil) && (a == nil || *a == *b)
}

// SignerApprovalScope is the approvals scope type of a signer's policies and requests.
const SignerApprovalScope = "pki-signer"

// GrantSpec is the access a pre-approval grants: its attributes and when it ends.
type GrantSpec struct {
	Attributes json.RawMessage
	ExpiresAt  *time.Time
}

// PreApprovalGrant is the grant a pre-approval issues; a window starts now.
func PreApprovalGrant(signer *Signer, limits SigningLimits, scope *SigningScope, now time.Time) GrantSpec {
	attributes := struct {
		SignerID    uuid.UUID     `json:"signerId"`
		SignerName  string        `json:"signerName"`
		MaxSignings *int          `json:"maxSignings,omitempty"`
		WindowStart *string       `json:"windowStart,omitempty"`
		Scope       *SigningScope `json:"scope,omitempty"`
	}{SignerID: signer.ID(), SignerName: signer.Name(), MaxSignings: limits.Signings, Scope: scope}
	var spec GrantSpec
	if limits.Window != nil {
		if d, ok := positiveDuration(*limits.Window); ok {
			start := now.UTC().Format("2006-01-02T15:04:05.000Z")
			end := now.Add(d)
			attributes.WindowStart, spec.ExpiresAt = &start, &end
		}
	}
	spec.Attributes, _ = json.Marshal(attributes)
	return spec
}

// GranteeRoles are the roles a user or identity holds on a signer, directly or through its groups.
type GranteeRoles []string

// AssertCanBeGranted refuses a grantee that is not a signer member, or only an auditor.
func (r GranteeRoles) AssertCanBeGranted() error {
	if len(r) == 0 {
		return errutil.BadRequest("Grantee is not a member of this signer.")
	}
	if !slices.ContainsFunc(r, func(role string) bool { return role != string(RoleAuditor) }) {
		return errutil.BadRequest("Grantee must be an Administrator or Operator on this signer.")
	}
	return nil
}
