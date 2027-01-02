package models

import (
	"slices"

	usermodels "github.com/infisical/api/internal/domain/platform/useraccount/models"
)

type Method string

const (
	MethodEmail    Method = "email"
	MethodTOTP     Method = "totp"
	MethodWebAuthn Method = "webauthn"
)

// Strongest first.
var MethodPriority = []Method{MethodWebAuthn, MethodTOTP, MethodEmail}

// ssoMfaTrustSignal: the org lets its identity provider's word that a SAML or OIDC login passed
// MFA stand in for Infisical's own challenge.
const ssoMfaTrustSignal = "signal"

// SatisfiedBy is what stood in for MFA on a sign-in that raised no challenge, as the audit log records it.
type SatisfiedBy string

const (
	SatisfiedByInfisical SatisfiedBy = "infisical"
	SatisfiedByIdp       SatisfiedBy = "idp"
	NotRequired          SatisfiedBy = "not-required"
)

// Policy is what a root organization's MFA settings require of its members.
type Policy struct {
	OrgID             string
	EnforceMfa        bool
	AllowedMfaMethods []string
	SsoMfaTrust       string
}

// PolicyUser is the user's own MFA choice.
type PolicyUser struct {
	IsMfaEnabled bool
	// SelectedMfaMethod is empty when the user never chose one.
	SelectedMfaMethod string
}

// SessionProof is what the signed-in session already proved.
type SessionProof struct {
	AuthMethod    usermodels.AuthMethod
	IdpMfaOrgID   string
	IsMfaVerified bool
	MfaMethod     string
	// HasOrgChanged: the session is moving into another root organization, which always asks again.
	HasOrgChanged bool
}

func (p Policy) isRequiredFor(user PolicyUser) bool { return p.EnforceMfa || user.IsMfaEnabled }

// AllowedMethodsFor lists the methods the organization accepts, strongest first (email when it
// lists none); without enforcement, the user's own method.
func (p Policy) AllowedMethodsFor(user PolicyUser) []Method {
	if !p.EnforceMfa {
		if user.SelectedMfaMethod == "" {
			return []Method{MethodEmail}
		}
		return []Method{Method(user.SelectedMfaMethod)}
	}
	var allowed []Method
	for _, method := range MethodPriority {
		if slices.Contains(p.AllowedMfaMethods, string(method)) {
			allowed = append(allowed, method)
		}
	}
	if len(allowed) == 0 {
		return []Method{MethodEmail}
	}
	return allowed
}

// Only SAML and OIDC carry a signed IdP signal, and the proof must name this organization, so one
// organization's verdict never carries into another.
func (p Policy) trustsIdp(session SessionProof) bool {
	if !p.EnforceMfa {
		return false
	}
	if !session.AuthMethod.IsSaml() && session.AuthMethod != usermodels.AuthMethodOIDC {
		return false
	}
	return p.SsoMfaTrust == ssoMfaTrustSignal && session.IdpMfaOrgID == p.OrgID
}

func (p Policy) SatisfiedBy(user PolicyUser, session SessionProof) SatisfiedBy {
	switch {
	case !p.isRequiredFor(user):
		return NotRequired
	case p.trustsIdp(session):
		return SatisfiedByIdp
	default:
		return SatisfiedByInfisical
	}
}

// RequiresChallenge reports whether the session has to prove MFA for this organization: it is
// required, the IdP's MFA doesn't stand in for it, and the session hasn't proved an allowed method.
func (p Policy) RequiresChallenge(user PolicyUser, session SessionProof) bool {
	if !p.isRequiredFor(user) || p.trustsIdp(session) {
		return false
	}
	return !session.IsMfaVerified || session.MfaMethod == "" || session.HasOrgChanged ||
		!slices.Contains(p.AllowedMethodsFor(user), Method(session.MfaMethod))
}

// RecoveryCodeAssurance is what a session records after a recovery code: it passes every MFA check,
// which is how a user who lost their only factor still reaches their MFA settings.
const RecoveryCodeAssurance = "recovery-code"

// StepUpChallenge is the method a sensitive action asks for and every method a prior proof may carry.
type StepUpChallenge struct {
	Challenge Method
	Accepted  []Method
}

// IsEnforced: the organization requires MFA of every member.
func (p Policy) IsEnforced() bool { return p.EnforceMfa }

// AllowedMethods are the methods the organization accepts, strongest first; email when it lists none.
func (p Policy) AllowedMethods() []Method {
	return Policy{EnforceMfa: true, AllowedMfaMethods: p.AllowedMfaMethods}.AllowedMethodsFor(PolicyUser{})
}

// ResolveChallenge picks the preferred method when it is allowed and set up, else the strongest that
// is. An empty challenge means the user must enroll an allowed method first.
func ResolveChallenge(allowed, enrolled []Method, preferred string) (usable []Method, challenge Method) {
	for _, method := range MethodPriority {
		if slices.Contains(allowed, method) && slices.Contains(enrolled, method) {
			usable = append(usable, method)
		}
	}
	if slices.Contains(usable, Method(preferred)) {
		return usable, Method(preferred)
	}
	if len(usable) > 0 {
		return usable, usable[0]
	}
	return usable, ""
}

func IsProofAccepted(proven string, accepted []Method) bool {
	return proven == RecoveryCodeAssurance || slices.Contains(accepted, Method(proven))
}

// StepUpChallenge is what a sensitive action in this organization challenges. Removing a factor
// (exclude) challenges a substitute, since the removed one is usually lost: every enforcing
// organization that accepts the removed factor must accept the substitute too, or a weaker
// organization's session could strip it. With no such substitute the factor itself is challenged.
func (p Policy) StepUpChallenge(user *PolicyUser, enrolled []Method, enforcing []Policy, exclude Method) StepUpChallenge {
	var policyUser PolicyUser
	if user != nil {
		policyUser = *user
	}
	allowed := p.AllowedMethodsFor(policyUser)
	usable, challenge := ResolveChallenge(allowed, enrolled, policyUser.SelectedMfaMethod)
	if challenge == "" {
		challenge = allowed[0]
	}
	resolved := StepUpChallenge{Challenge: challenge, Accepted: usable}
	if len(usable) == 0 {
		resolved.Accepted = []Method{challenge}
	}
	if user == nil || exclude == "" {
		return resolved
	}

	var affected [][]Method
	for _, org := range enforcing {
		if orgAllowed := org.AllowedMethods(); slices.Contains(orgAllowed, exclude) {
			affected = append(affected, orgAllowed)
		}
	}
	if len(affected) > 0 {
		var acceptedByAll, substitutes []Method
		for _, method := range enrolled {
			if acceptedEverywhere(method, affected) {
				acceptedByAll = append(acceptedByAll, method)
				if method != exclude {
					substitutes = append(substitutes, method)
				}
			}
		}
		if len(substitutes) == 0 {
			return StepUpChallenge{Challenge: exclude, Accepted: []Method{exclude}}
		}
		substitute := substitutes[0]
		if slices.Contains(substitutes, challenge) {
			substitute = challenge
		} else if slices.Contains(substitutes, Method(policyUser.SelectedMfaMethod)) {
			substitute = Method(policyUser.SelectedMfaMethod)
		}
		return StepUpChallenge{Challenge: substitute, Accepted: acceptedByAll}
	}

	if challenge != exclude {
		return resolved
	}
	replacement := firstOther(usable, exclude)
	if replacement == "" {
		replacement = firstOther(enrolled, exclude)
	}
	if replacement == "" {
		return resolved
	}
	if !slices.Contains(resolved.Accepted, replacement) {
		resolved.Accepted = append(slices.Clone(resolved.Accepted), replacement)
	}
	resolved.Challenge = replacement
	return resolved
}

func acceptedEverywhere(method Method, allowedByOrg [][]Method) bool {
	for _, allowed := range allowedByOrg {
		if !slices.Contains(allowed, method) {
			return false
		}
	}
	return true
}

func firstOther(methods []Method, exclude Method) Method {
	for _, method := range methods {
		if method != exclude {
			return method
		}
	}
	return ""
}
