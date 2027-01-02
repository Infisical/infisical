// Package models holds the rules a sign-in applies to the organization the user selects.
package models

import (
	"slices"

	usermodels "github.com/infisical/api/internal/domain/platform/useraccount/models"
)

type MfaMethod string

const (
	MfaMethodEmail    MfaMethod = "email"
	MfaMethodTOTP     MfaMethod = "totp"
	MfaMethodWebAuthn MfaMethod = "webauthn"
)

// Strongest first.
var mfaMethodPriority = []MfaMethod{MfaMethodWebAuthn, MfaMethodTOTP, MfaMethodEmail}

// ssoMfaTrustSignal: the org lets its identity provider's word that a SAML or OIDC login passed
// MFA stand in for Infisical's own challenge.
const ssoMfaTrustSignal = "signal"

// MfaSatisfiedBy is what stood in for MFA on a sign-in that raised no challenge, as the audit log records it.
type MfaSatisfiedBy string

const (
	MfaSatisfiedByInfisical MfaSatisfiedBy = "infisical"
	MfaSatisfiedByIdp       MfaSatisfiedBy = "idp"
	MfaNotRequired          MfaSatisfiedBy = "not-required"
)

// MfaPolicy is what a root organization's MFA settings require of its members.
type MfaPolicy struct {
	OrgID             string
	EnforceMfa        bool
	AllowedMfaMethods []string
	SsoMfaTrust       string
}

// MfaUser is the user's own MFA choice.
type MfaUser struct {
	IsMfaEnabled bool
	// SelectedMfaMethod is empty when the user never chose one.
	SelectedMfaMethod string
}

// MfaSession is what the signed-in session already proved.
type MfaSession struct {
	AuthMethod    usermodels.AuthMethod
	IdpMfaOrgID   string
	IsMfaVerified bool
	MfaMethod     string
	// HasOrgChanged: the session is moving into another root organization, which always asks again.
	HasOrgChanged bool
}

func (p MfaPolicy) isRequiredFor(user MfaUser) bool { return p.EnforceMfa || user.IsMfaEnabled }

// AllowedMethodsFor lists the methods the organization accepts, strongest first (email when it
// lists none); without enforcement, the user's own method.
func (p MfaPolicy) AllowedMethodsFor(user MfaUser) []MfaMethod {
	if !p.EnforceMfa {
		if user.SelectedMfaMethod == "" {
			return []MfaMethod{MfaMethodEmail}
		}
		return []MfaMethod{MfaMethod(user.SelectedMfaMethod)}
	}
	var allowed []MfaMethod
	for _, method := range mfaMethodPriority {
		if slices.Contains(p.AllowedMfaMethods, string(method)) {
			allowed = append(allowed, method)
		}
	}
	if len(allowed) == 0 {
		return []MfaMethod{MfaMethodEmail}
	}
	return allowed
}

// Only SAML and OIDC carry a signed IdP signal, and the proof must name this organization, so one
// organization's verdict never carries into another.
func (p MfaPolicy) trustsIdp(session MfaSession) bool {
	if !p.EnforceMfa {
		return false
	}
	if !session.AuthMethod.IsSaml() && session.AuthMethod != usermodels.AuthMethodOIDC {
		return false
	}
	return p.SsoMfaTrust == ssoMfaTrustSignal && session.IdpMfaOrgID == p.OrgID
}

func (p MfaPolicy) SatisfiedBy(user MfaUser, session MfaSession) MfaSatisfiedBy {
	switch {
	case !p.isRequiredFor(user):
		return MfaNotRequired
	case p.trustsIdp(session):
		return MfaSatisfiedByIdp
	default:
		return MfaSatisfiedByInfisical
	}
}

// RequiresChallenge reports whether the session has to prove MFA for this organization: it is
// required, the IdP's MFA doesn't stand in for it, and the session hasn't proved an allowed method.
func (p MfaPolicy) RequiresChallenge(user MfaUser, session MfaSession) bool {
	if !p.isRequiredFor(user) || p.trustsIdp(session) {
		return false
	}
	return !session.IsMfaVerified || session.MfaMethod == "" || session.HasOrgChanged ||
		!slices.Contains(p.AllowedMethodsFor(user), MfaMethod(session.MfaMethod))
}
