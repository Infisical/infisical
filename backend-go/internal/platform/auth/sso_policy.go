package auth

import "github.com/google/uuid"

// Sign-in methods a user session can carry (AuthMethod in lib/auth/actor-types.ts).
const (
	AuthMethodEmail         ActorAuthMethod = "email"
	AuthMethodGoogle        ActorAuthMethod = "google"
	AuthMethodGithub        ActorAuthMethod = "github"
	AuthMethodGitlab        ActorAuthMethod = "gitlab"
	AuthMethodOktaSaml      ActorAuthMethod = "okta-saml"
	AuthMethodAzureSaml     ActorAuthMethod = "azure-saml"
	AuthMethodJumpcloudSaml ActorAuthMethod = "jumpcloud-saml"
	AuthMethodGoogleSaml    ActorAuthMethod = "google-saml"
	AuthMethodKeycloakSaml  ActorAuthMethod = "keycloak-saml"
	AuthMethodAuth0Saml     ActorAuthMethod = "auth0-saml"
	AuthMethodLdap          ActorAuthMethod = "ldap"
	AuthMethodOidc          ActorAuthMethod = "oidc"
)

// IsSaml reports whether the session was signed in through a SAML provider.
func (m ActorAuthMethod) IsSaml() bool {
	switch m {
	case AuthMethodAzureSaml, AuthMethodOktaSaml, AuthMethodJumpcloudSaml, AuthMethodGoogleSaml, AuthMethodKeycloakSaml, AuthMethodAuth0Saml:
		return true
	default:
		return false
	}
}

// Error names of a session the organization's sign-in policy refuses.
const (
	ForeignSsoSessionErrorName = "ForeignSsoSession"
	SsoRequiredErrorName       = "OrgSsoRequired"
)

// SsoRefusal is why a session does not satisfy an organization's sign-in policy.
type SsoRefusal struct {
	Name    string
	Message string
}

// SsoPolicy is a root organization's sign-in policy. Every session in the
// organization tree has to satisfy it; sub-organizations use their root's.
type SsoPolicy struct {
	RootOrgID             uuid.UUID
	AuthEnforced          bool
	GoogleSsoAuthEnforced bool
	// AllowsBypass lets a refused user through on their root organization roles; the caller checks those.
	AllowsBypass bool
}

// RefusalFor returns nil when the session satisfies the policy. It does not
// apply the bypass. sessionRootOrgID is the root organization whose identity
// provider issued the session: uuid.Nil for own-credential sessions and for
// tokens minted before the claim existed, which are judged on the method alone.
func (p SsoPolicy) RefusalFor(method ActorAuthMethod, sessionRootOrgID uuid.UUID) *SsoRefusal {
	if p.GoogleSsoAuthEnforced && method != AuthMethodGoogle {
		return &SsoRefusal{
			Name:    SsoRequiredErrorName,
			Message: "Organization authentication is enforced. Cannot access org-scoped resource. Login with Google SSO to access this resource.",
		}
	}
	if p.AuthEnforced && !method.IsSaml() && method != AuthMethodOidc && method != AuthMethodLdap {
		return &SsoRefusal{
			Name:    SsoRequiredErrorName,
			Message: "Organization authentication is enforced. Cannot access org-scoped resource. Login with your organization's SSO to access this resource.",
		}
	}
	// Otherwise a session from another organization's identity provider would pass enforcement here without
	// this organization's provider, MFA or deprovisioning ever seeing the login.
	if p.AuthEnforced && sessionRootOrgID != uuid.Nil && sessionRootOrgID != p.RootOrgID {
		return &SsoRefusal{
			Name:    ForeignSsoSessionErrorName,
			Message: "This organization requires its own SSO. Your session was issued by another organization's identity provider; log in again through this organization's SSO.",
		}
	}
	return nil
}
