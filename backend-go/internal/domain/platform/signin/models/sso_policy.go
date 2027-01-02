package models

import (
	usermodels "github.com/infisical/api/internal/domain/platform/useraccount/models"
	"github.com/infisical/api/internal/platform/errutil"
)

// SsoPolicy is what a root organization's SSO enforcement makes of a user selecting it: whether
// Google SSO lets the sign-in through and whether it is a break-glass sign-in the admins are told
// about. Refusing the session itself is the authenticator's job; this judges the selection after it.
type SsoPolicy struct {
	RootOrgID             string
	AuthEnforced          bool
	GoogleSsoAuthEnforced bool
	BypassOrgAuthEnabled  bool
}

func (p SsoPolicy) isOutsideGoogleSso(method usermodels.AuthMethod) bool {
	return p.GoogleSsoAuthEnforced && method != usermodels.AuthMethodGoogle
}

// NeedsGoogleSsoBypass reports whether the sign-in gets through Google SSO enforcement only if the
// user may bypass it, so the caller looks the bypass up only then.
func (p SsoPolicy) NeedsGoogleSsoBypass(method usermodels.AuthMethod) bool {
	return p.isOutsideGoogleSso(method) && p.BypassOrgAuthEnabled
}

func (p SsoPolicy) AssertGoogleSsoSatisfied(method usermodels.AuthMethod, canBypass bool) error {
	if p.isOutsideGoogleSso(method) && !(p.BypassOrgAuthEnabled && canBypass) {
		return errutil.Forbidden("Google SSO is enforced for this organization. Please use Google SSO to login.")
	}
	return nil
}

// A session counts as the organization's own when its SAML, OIDC or LDAP provider issued it.
// issuingRootOrgID is empty on tokens minted before the claim existed; those are judged on the method.
func (p SsoPolicy) isIssuedByOrg(method usermodels.AuthMethod, issuingRootOrgID string) bool {
	if !method.IsSaml() && method != usermodels.AuthMethodOIDC && method != usermodels.AuthMethodLDAP {
		return false
	}
	return issuingRootOrgID == "" || issuingRootOrgID == p.RootOrgID
}

// IsBreakGlass is only asked once the sign-in got through, so getting here past enforcement means
// the user used their bypass.
func (p SsoPolicy) IsBreakGlass(method usermodels.AuthMethod, issuingRootOrgID string) bool {
	if !p.BypassOrgAuthEnabled || method == usermodels.AuthMethodGoogle {
		return false
	}
	return (p.AuthEnforced && !p.isIssuedByOrg(method, issuingRootOrgID)) || p.GoogleSsoAuthEnforced
}
