// Package models holds a user account: the person who signs in, their profile and how they may sign in.
package models

import (
	"encoding/json"
	"fmt"
	"math"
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

// FullName joins the first and last name the way the TS template literal does, "null" for a missing part.
func (u *User) FullName() string {
	part := func(v *string) string {
		if v == nil {
			return "null"
		}
		return *v
	}
	return part(u.rec.FirstName) + " " + part(u.rec.LastName)
}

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

// IsSaml reports whether the method is one of the SAML providers.
func (m AuthMethod) IsSaml() bool {
	switch m {
	case AuthMethodOktaSAML, AuthMethodAzureSAML, AuthMethodJumpCloudSAML, AuthMethodGoogleSAML,
		AuthMethodKeycloakSAML, AuthMethodAuth0SAML:
		return true
	default:
		return false
	}
}

// IsAccepted reports whether the person completed their account.
func (u *User) IsAccepted() bool { return u.rec.IsAccepted != nil && *u.rec.IsAccepted }

func (u *User) IsMfaEnabled() bool { return u.rec.IsMfaEnabled != nil && *u.rec.IsMfaEnabled }

// SelectedMfaMethod is empty when the user never chose one.
func (u *User) SelectedMfaMethod() string {
	if u.rec.SelectedMfaMethod == nil {
		return ""
	}
	return *u.rec.SelectedMfaMethod
}

func userLocked(message string) error { return errutil.Forbidden("%s", message).WithName("UserLocked") }

// AssertNotLockedForSignIn refuses a user locked out by failed MFA attempts, for good or until a time.
func (u *User) AssertNotLockedForSignIn(now time.Time) error {
	if u.rec.IsLocked != nil && *u.rec.IsLocked {
		return userLocked("User is locked due to multiple failed login attempts. An email has been sent to you in order to unlock your account. You can also reset your password to unlock your account.")
	}
	if u.rec.TemporaryLockDateEnd == nil || !now.Before(*u.rec.TemporaryLockDateEnd) {
		return nil
	}
	seconds := u.rec.TemporaryLockDateEnd.Sub(now).Seconds()
	wait := fmt.Sprintf("%d seconds", int(math.Ceil(seconds)))
	if seconds > 60 {
		wait = fmt.Sprintf("%d minutes", int(math.Ceil(seconds/60)))
	}
	return userLocked("User is temporary locked due to multiple failed login attempts. Try again after " + wait +
		". You can also reset your password now to proceed.")
}

type device struct {
	IP        string `json:"ip"`
	UserAgent string `json:"userAgent"`
}

// RecordDevice remembers a device the user signed in from and reports whether it is new.
func (u *User) RecordDevice(ip, userAgent string) (isNew bool, err error) {
	var devices []device
	if len(u.rec.Devices) > 0 {
		if err := json.Unmarshal(u.rec.Devices, &devices); err != nil {
			return false, fmt.Errorf("decode user devices: %w", err)
		}
	}
	if slices.Contains(devices, device{IP: ip, UserAgent: userAgent}) {
		return false, nil
	}
	encoded, err := json.Marshal(append(devices, device{IP: ip, UserAgent: userAgent}))
	if err != nil {
		return false, fmt.Errorf("encode user devices: %w", err)
	}
	u.rec.Devices = encoded
	return true, nil
}

func (u *User) HasAuthMethod(method AuthMethod) bool {
	return slices.Contains(u.rec.AuthMethods, method)
}
