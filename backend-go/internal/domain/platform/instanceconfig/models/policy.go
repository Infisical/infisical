package models

import (
	"slices"
	"strings"

	"github.com/infisical/api/internal/platform/errutil"
)

// LoginMethod is a way of signing in that an instance admin can turn on or off.
type LoginMethod string

const (
	LoginMethodEmail  LoginMethod = "email"
	LoginMethodGoogle LoginMethod = "google"
	LoginMethodGitHub LoginMethod = "github"
	LoginMethodGitLab LoginMethod = "gitlab"
	LoginMethodSAML   LoginMethod = "saml"
	LoginMethodLDAP   LoginMethod = "ldap"
	LoginMethodOIDC   LoginMethod = "oidc"
)

var loginMethods = []LoginMethod{
	LoginMethodEmail, LoginMethodGoogle, LoginMethodGitHub, LoginMethodGitLab,
	LoginMethodSAML, LoginMethodLDAP, LoginMethodOIDC,
}

// LoginPolicy answers which login methods the instance accepts. A nil method list means every method.
type LoginPolicy struct {
	enabledLoginMethods []string
	trustLdapEmails     *bool
	defaultAuthOrgID    *string
}

func (p LoginPolicy) Allows(method LoginMethod) bool {
	return p.enabledLoginMethods == nil || slices.Contains(p.enabledLoginMethods, string(method))
}

func (p LoginPolicy) TrustsLdapEmails() bool { return p.trustLdapEmails != nil && *p.trustLdapEmails }

func (p LoginPolicy) DefaultAuthOrgID() *string { return p.defaultAuthOrgID }

func validateLoginMethods(methods []LoginMethod) error {
	if len(methods) == 0 {
		return errutil.BadRequest("At least one login method should be enabled.")
	}
	var unknown []string
	for _, m := range methods {
		if !slices.Contains(loginMethods, m) {
			unknown = append(unknown, string(m))
		}
	}
	if len(unknown) > 0 {
		return errutil.BadRequest("Unknown login method: %s", strings.Join(unknown, ", "))
	}
	return nil
}

// SignUpRefusal is why an email may not sign up; each flow words the refusal itself.
type SignUpRefusal string

const (
	SignUpAllowed                 SignUpRefusal = ""
	SignUpRefusalClosed           SignUpRefusal = "closed"
	SignUpRefusalDomainNotAllowed SignUpRefusal = "domain-not-allowed"
)

// SignUpPolicy answers whether an email may create an account on this instance.
type SignUpPolicy struct {
	allowSignUp         *bool
	allowedSignUpDomain *string
}

func (p SignUpPolicy) IsOpen() bool { return p.allowSignUp != nil && *p.allowSignUp }

func (p SignUpPolicy) RefusalFor(email string) SignUpRefusal {
	if !p.IsOpen() {
		return SignUpRefusalClosed
	}
	if p.allowedSignUpDomain != nil && *p.allowedSignUpDomain != "" &&
		!MatchesAllowedEmailDomain(email, *p.allowedSignUpDomain) {
		return SignUpRefusalDomainNotAllowed
	}
	return SignUpAllowed
}

// MatchesAllowedEmailDomain reports whether email's domain is in the comma-separated allow list.
// "*.example.com" matches example.com and its subdomains; an empty list allows every domain.
func MatchesAllowedEmailDomain(email, allowedDomains string) bool {
	if strings.TrimSpace(allowedDomains) == "" {
		return true
	}
	parts := strings.Split(email, "@")
	if len(parts) != 2 || strings.TrimSpace(parts[1]) == "" {
		return false
	}
	domain := strings.ToLower(strings.TrimSpace(parts[1]))
	for _, pattern := range strings.Split(allowedDomains, ",") {
		pattern = strings.ToLower(strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(pattern), "@")))
		if pattern == "" {
			continue
		}
		if suffix, ok := strings.CutPrefix(pattern, "*."); ok {
			suffix = strings.TrimSpace(suffix)
			if suffix != "" && (domain == suffix || strings.HasSuffix(domain, "."+suffix)) {
				return true
			}
		} else if domain == pattern {
			return true
		}
	}
	return false
}
