// Package models holds an organization's SSO settings: how its members must sign in.
package models

import (
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

// Provider is an SSO method an organization can configure.
type Provider string

const (
	ProviderSAML Provider = "saml"
	ProviderOIDC Provider = "oidc"
	ProviderLDAP Provider = "ldap"
)

func (p Provider) label() string {
	switch p {
	case ProviderSAML:
		return "SAML"
	case ProviderOIDC:
		return "OIDC"
	case ProviderLDAP:
		return "LDAP"
	}
	return string(p)
}

// MFATrust says whether the identity provider's MFA counts as Infisical's.
type MFATrust string

const (
	MFATrustNone   MFATrust = "none"
	MFATrustSignal MFATrust = "signal"
	MFATrustAlways MFATrust = "always"
)

// ActiveMethod is an active SSO config of the org and when it was last signed in through.
type ActiveMethod struct {
	Method   Provider
	LastUsed *time.Time
}

// Record is the stored shape: the SSO columns of the organization's row.
type Record struct {
	OrgID                 uuid.UUID
	AuthEnforced          bool
	ScimEnabled           bool
	GoogleSsoAuthEnforced bool
	GoogleSsoAuthLastUsed *time.Time
	BypassOrgAuthEnabled  bool
	SsoMfaTrust           MFATrust
	TrustSsoEmails        bool
}

// Settings decides what an org may enforce: SAML/OIDC/LDAP or Google SSO, SCIM provisioning,
// admin bypass, whether the IdP's MFA counts and whether the emails it sends are taken as verified.
type Settings struct {
	rec Record
}

// Restore trusts stored data; only stores call it.
func Restore(rec Record) *Settings { return &Settings{rec: rec} }

func (s *Settings) Record() Record            { return s.rec }
func (s *Settings) OrgID() uuid.UUID          { return s.rec.OrgID }
func (s *Settings) IsSsoEnforced() bool       { return s.rec.AuthEnforced }
func (s *Settings) IsScimEnabled() bool       { return s.rec.ScimEnabled }
func (s *Settings) IsGoogleSsoEnforced() bool { return s.rec.GoogleSsoAuthEnforced }
func (s *Settings) AllowsAdminBypass() bool   { return s.rec.BypassOrgAuthEnabled }
func (s *Settings) MFATrust() MFATrust        { return s.rec.SsoMfaTrust }

// TrustsSsoEmails reports whether a first SAML or OIDC sign-in takes the IdP's email as verified.
// The caller says whether the instance allows that at all (never on Infisical Cloud).
func (s *Settings) TrustsSsoEmails(emailTrustAllowed bool) bool {
	return emailTrustAllowed && s.rec.TrustSsoEmails
}

// AssertCanActivateConfig refuses activating a SAML, OIDC or LDAP config while Google SSO is enforced.
func (s *Settings) AssertCanActivateConfig(provider Provider) error {
	if !s.rec.GoogleSsoAuthEnforced {
		return nil
	}
	label := provider.label()
	return errutil.BadRequest("You cannot enable %s SSO while Google OAuth is enforced. Disable Google OAuth enforcement to enable %s SSO.", label, label)
}

// SignInChange holds the settings a caller wants to change; nil leaves a setting as it is.
type SignInChange struct {
	AuthEnforced          *bool
	GoogleSsoAuthEnforced *bool
	BypassOrgAuthEnabled  *bool
	SsoMfaTrust           *MFATrust
	TrustSsoEmails        *bool
}

func isTrue(b *bool) bool { return b != nil && *b }

func find(methods []ActiveMethod, provider Provider) *ActiveMethod {
	for i := range methods {
		if methods[i].Method == provider {
			return &methods[i]
		}
	}
	return nil
}

// ChangeSignInSettings applies change. Enforcing a method needs a sign-in through it first, so a
// misconfigured provider cannot lock every member out. Plan checks are the caller's.
func (s *Settings) ChangeSignInSettings(change SignInChange, activeMethods []ActiveMethod) error {
	willEnforceSso, willEnforceGoogle := s.rec.AuthEnforced, s.rec.GoogleSsoAuthEnforced
	if change.AuthEnforced != nil {
		willEnforceSso = *change.AuthEnforced
	}
	if change.GoogleSsoAuthEnforced != nil {
		willEnforceGoogle = *change.GoogleSsoAuthEnforced
	}
	if willEnforceSso && willEnforceGoogle && (isTrue(change.AuthEnforced) || isTrue(change.GoogleSsoAuthEnforced)) {
		return errutil.BadRequest("SSO enforcement and Google SSO enforcement cannot be enabled at the same time.")
	}

	providers := []Provider{ProviderSAML, ProviderOIDC, ProviderLDAP}
	if isTrue(change.AuthEnforced) {
		if len(activeMethods) == 0 {
			return errutil.BadRequest("Cannot enforce SSO because the organization has no active SAML, OIDC or LDAP configuration.")
		}
		for _, p := range providers {
			if m := find(activeMethods, p); m != nil && m.LastUsed == nil {
				return errutil.BadRequest("To apply the new %s auth enforcement, please log in via %s at least once. This step is required to enforce %s-based authentication.", p.label(), p.label(), p.label())
			}
		}
	}
	if isTrue(change.GoogleSsoAuthEnforced) {
		for _, p := range providers {
			if find(activeMethods, p) != nil {
				return errutil.BadRequest("Cannot enable Google OAuth enforcement while %s SSO is configured. Disable %s SSO to enforce Google OAuth.", p.label(), p.label())
			}
		}
		if s.rec.GoogleSsoAuthLastUsed == nil {
			return errutil.BadRequest("Google SSO auth enforcement cannot be enabled because Google SSO has not been used yet. Please log in via Google SSO at least once before enforcing it for your organization.")
		}
	}

	s.rec.AuthEnforced, s.rec.GoogleSsoAuthEnforced = willEnforceSso, willEnforceGoogle
	if change.BypassOrgAuthEnabled != nil {
		s.rec.BypassOrgAuthEnabled = *change.BypassOrgAuthEnabled
	}
	if change.SsoMfaTrust != nil {
		s.rec.SsoMfaTrust = *change.SsoMfaTrust
	}
	if change.TrustSsoEmails != nil {
		s.rec.TrustSsoEmails = *change.TrustSsoEmails
	}
	return nil
}

// ChangeScim turns SCIM provisioning on or off; on needs an active SAML or OIDC config.
func (s *Settings) ChangeScim(enabled bool, activeMethods []ActiveMethod) error {
	if enabled && find(activeMethods, ProviderSAML) == nil && find(activeMethods, ProviderOIDC) == nil {
		return errutil.BadRequest("Cannot enable SCIM when neither SAML or OIDC is configured.")
	}
	s.rec.ScimEnabled = enabled
	return nil
}

// DisableEnforcement turns SSO enforcement and SCIM off after the active config changed or went,
// and reports whether either was on.
func (s *Settings) DisableEnforcement() bool {
	wasOn := s.rec.AuthEnforced || s.rec.ScimEnabled
	s.rec.AuthEnforced, s.rec.ScimEnabled = false, false
	return wasOn
}

func (s *Settings) RecordGoogleSsoUse(now time.Time) { s.rec.GoogleSsoAuthLastUsed = &now }
