// Package models holds a user account: the person who signs in, their profile and how they may sign in.
package models

import (
	"encoding/json"
	"slices"
	"strings"
	"time"

	"github.com/infisical/api/internal/platform/crypto/password"
	"github.com/infisical/api/internal/platform/errutil"
)

type AuthMethod string

const (
	AuthMethodEmail         AuthMethod = "email"
	AuthMethodGoogle        AuthMethod = "google"
	AuthMethodGitHub        AuthMethod = "github"
	AuthMethodGitLab        AuthMethod = "gitlab"
	AuthMethodOktaSAML      AuthMethod = "okta-saml"
	AuthMethodAzureSAML     AuthMethod = "azure-saml"
	AuthMethodJumpCloudSAML AuthMethod = "jumpcloud-saml"
	AuthMethodGoogleSAML    AuthMethod = "google-saml"
	AuthMethodKeycloakSAML  AuthMethod = "keycloak-saml"
	AuthMethodAuth0SAML     AuthMethod = "auth0-saml"
	AuthMethodLDAP          AuthMethod = "ldap"
	AuthMethodOIDC          AuthMethod = "oidc"
)

// AuthMethods lists every way an account can sign in.
func AuthMethods() []AuthMethod {
	return []AuthMethod{
		AuthMethodEmail, AuthMethodGoogle, AuthMethodGitHub, AuthMethodGitLab, AuthMethodOktaSAML,
		AuthMethodAzureSAML, AuthMethodJumpCloudSAML, AuthMethodGoogleSAML, AuthMethodKeycloakSAML,
		AuthMethodAuth0SAML, AuthMethodLDAP, AuthMethodOIDC,
	}
}

// Record is a user as stored. Pointers are nullable columns.
type Record struct {
	ID                                string
	Email                             *string
	AuthMethods                       []AuthMethod // nil when signup has not finished
	SuperAdmin                        *bool
	FirstName                         *string
	LastName                          *string
	IsAccepted                        *bool
	IsMfaEnabled                      *bool
	Devices                           json.RawMessage
	CreatedAt                         time.Time
	UpdatedAt                         time.Time
	IsGhost                           bool
	Username                          string
	IsEmailVerified                   *bool
	ConsecutiveFailedMfaAttempts      *int
	IsLocked                          *bool
	TemporaryLockDateEnd              *time.Time
	ConsecutiveFailedPasswordAttempts *int
	SelectedMfaMethod                 *string
	HashedPassword                    *string
	IsGoogleVerified                  *bool
	IsGitHubVerified                  *bool
	IsGitLabVerified                  *bool
	LastSeenAnnouncementID            *string
}

// KeyMaterial is the user's end-to-end encryption keys (user_encryption_keys); every field is
// absent for an account that never had them.
type KeyMaterial struct {
	PublicKey           *string
	EncryptedPrivateKey *string
	IV                  *string
	Tag                 *string
	Salt                *string
	ProtectedKey        *string
	ProtectedKeyIV      *string
	ProtectedKeyTag     *string
}

// Profile is what a user sees of their own account. The password hash is never part of it.
type Profile struct {
	User Record
	Keys KeyMaterial
}

type User struct {
	rec             Record
	passwordCleared bool
}

// Restore trusts stored data; only stores call it.
func Restore(rec Record) *User { return &User{rec: rec} }

func (u *User) ID() string     { return u.rec.ID }
func (u *User) Record() Record { return u.rec }

// PasswordCleared is true once a change dropped email sign-in, so the store clears the hash too.
func (u *User) PasswordCleared() bool { return u.passwordCleared }

func (u *User) UsesEmailAuth() bool { return slices.Contains(u.rec.AuthMethods, AuthMethodEmail) }
func (u *User) HasPassword() bool   { return u.rec.HashedPassword != nil && *u.rec.HashedPassword != "" }
func (u *User) IsEmailVerified() bool {
	return u.rec.IsEmailVerified != nil && *u.rec.IsEmailVerified
}

// FailedPasswordAttempts counts the wrong passwords since the last right one.
func (u *User) FailedPasswordAttempts() int {
	if u.rec.ConsecutiveFailedPasswordAttempts == nil {
		return 0
	}
	return *u.rec.ConsecutiveFailedPasswordAttempts
}

// MatchesPassword is false for an account with no password.
func (u *User) MatchesPassword(candidate string) (bool, error) {
	if !u.HasPassword() {
		return false, nil
	}
	return password.Compare(candidate, *u.rec.HashedPassword)
}

func (u *User) Rename(firstName, lastName string) {
	u.rec.FirstName, u.rec.LastName = &firstName, &lastName
}

// ChangeAuthMethods replaces how the account signs in. LDAP is set by the LDAP sign-in alone.
// Dropping email sign-in clears the password, so no stale credential lingers; turning it back on
// needs a fresh password through the setup flow.
func (u *User) ChangeAuthMethods(methods []AuthMethod) error {
	if slices.Contains(u.rec.AuthMethods, AuthMethodLDAP) || slices.Contains(methods, AuthMethodLDAP) {
		return errutil.BadRequest("LDAP auth method cannot be updated").WithName("UpdateAuthMethods")
	}
	dropsEmail := slices.Contains(u.rec.AuthMethods, AuthMethodEmail) && !slices.Contains(methods, AuthMethodEmail)
	u.rec.AuthMethods = slices.Clone(methods)
	if dropsEmail {
		u.rec.HashedPassword = nil
		u.passwordCleared = true
	}
	return nil
}

// NormalizeEmail is how every email and username is compared and stored. It does not check it is an address.
func NormalizeEmail(raw string) string { return strings.TrimSpace(strings.ToLower(raw)) }

// PasswordHandshakeKeys is what the SRP handshake needs of an account.
type PasswordHandshakeKeys struct {
	UserID      string
	Username    string
	IsAccepted  bool
	AuthMethods []AuthMethod
	Salt        *string
	Verifier    *string
}
