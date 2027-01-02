package models

import (
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/iputil"
)

// AuthMethodConfigRecord is the columns every auth method table shares: the
// identity it belongs to and the access token policy it issues with.
type AuthMethodConfigRecord struct {
	ID         string
	IdentityID string
	Policy     AccessTokenPolicyRecord
	CreatedAt  time.Time
	UpdatedAt  time.Time
	// Version is the row's Postgres xmin as read; empty until the row is stored.
	Version string
}

func newAuthMethodConfigRecord(identityID string, policy AccessTokenPolicy, now time.Time) AuthMethodConfigRecord {
	return AuthMethodConfigRecord{ID: uuid.NewString(), IdentityID: identityID, Policy: policy.Record(), CreatedAt: now, UpdatedAt: now}
}

// TokenAuth is an identity's Token Auth config: the policy the tokens an admin
// creates for it are issued with.
type TokenAuth struct{ r AuthMethodConfigRecord }

func NewTokenAuth(identityID string, policy AccessTokenPolicy, now time.Time) *TokenAuth {
	return &TokenAuth{r: newAuthMethodConfigRecord(identityID, policy, now)}
}

func RestoreTokenAuth(r AuthMethodConfigRecord) *TokenAuth { return &TokenAuth{r: r} }

func (t *TokenAuth) ID() string                       { return t.r.ID }
func (t *TokenAuth) IdentityID() string               { return t.r.IdentityID }
func (t *TokenAuth) Policy() AccessTokenPolicy        { return RestoreAccessTokenPolicy(t.r.Policy) }
func (t *TokenAuth) Version() string                  { return t.r.Version }
func (t *TokenAuth) CreatedAt() time.Time             { return t.r.CreatedAt }
func (t *TokenAuth) UpdatedAt() time.Time             { return t.r.UpdatedAt }
func (t *TokenAuth) Record() AuthMethodConfigRecord   { return t.r }
func (t *TokenAuth) ChangePolicy(p AccessTokenPolicy) { t.r.Policy = p.Record() }

// UniversalAuthRecord is the identity_universal_auths row.
type UniversalAuthRecord struct {
	AuthMethodConfigRecord
	Lockout  LockoutPolicyRecord
	ClientID string
	// ClientSecretTrustedIPs is where a client secret may be presented from,
	// separate from where its access tokens may be used.
	ClientSecretTrustedIPs []iputil.TrustedIP
}

// UniversalAuth is an identity's Universal Auth config: its client ID, where its
// client secrets may log in from, and its lockout.
type UniversalAuth struct{ r UniversalAuthRecord }

func NewUniversalAuth(identityID string, policy AccessTokenPolicy, clientSecretTrustedIPs []iputil.TrustedIP, lockout LockoutPolicyRecord, now time.Time) *UniversalAuth {
	return &UniversalAuth{r: UniversalAuthRecord{
		AuthMethodConfigRecord: newAuthMethodConfigRecord(identityID, policy, now),
		Lockout:                lockout, ClientID: uuid.NewString(), ClientSecretTrustedIPs: clientSecretTrustedIPs,
	}}
}

func RestoreUniversalAuth(r UniversalAuthRecord) *UniversalAuth { return &UniversalAuth{r: r} }

func (u *UniversalAuth) ID() string                   { return u.r.ID }
func (u *UniversalAuth) IdentityID() string           { return u.r.IdentityID }
func (u *UniversalAuth) ClientID() string             { return u.r.ClientID }
func (u *UniversalAuth) Policy() AccessTokenPolicy    { return RestoreAccessTokenPolicy(u.r.Policy) }
func (u *UniversalAuth) Version() string              { return u.r.Version }
func (u *UniversalAuth) LockoutPolicy() LockoutPolicy { return RestoreLockoutPolicy(u.r.Lockout) }
func (u *UniversalAuth) Record() UniversalAuthRecord  { return u.r }

// LockoutSelector names the lockout counter: one per client ID.
type LockoutSelector struct {
	IdentityID string
	AuthMethod auth.IdentityAuthMethod
	Slug       string
}

func (u *UniversalAuth) LockoutSelector() LockoutSelector {
	return LockoutSelector{IdentityID: u.r.IdentityID, AuthMethod: auth.IdentityAuthMethodUniversal, Slug: u.r.ClientID}
}

func (u *UniversalAuth) AssertClientIPTrusted(ipAddress string) error {
	return AssertIPTrusted(ipAddress, u.r.ClientSecretTrustedIPs)
}

// UniversalAuthChanges is a partial update; a nil field keeps its value.
type UniversalAuthChanges struct {
	ClientSecretTrustedIPs     *[]iputil.TrustedIP
	LockoutEnabled             *bool
	LockoutThreshold           *int64
	LockoutDurationSeconds     *int64
	LockoutCounterResetSeconds *int64
}

func (u *UniversalAuth) Reconfigure(c UniversalAuthChanges, policy AccessTokenPolicy) {
	u.r.Policy = policy.Record()
	if c.ClientSecretTrustedIPs != nil {
		u.r.ClientSecretTrustedIPs = *c.ClientSecretTrustedIPs
	}
	if c.LockoutEnabled != nil {
		u.r.Lockout.Enabled = *c.LockoutEnabled
	}
	if c.LockoutThreshold != nil {
		u.r.Lockout.Threshold = *c.LockoutThreshold
	}
	if c.LockoutDurationSeconds != nil {
		u.r.Lockout.DurationSeconds = *c.LockoutDurationSeconds
	}
	if c.LockoutCounterResetSeconds != nil {
		u.r.Lockout.CounterResetSeconds = *c.LockoutCounterResetSeconds
	}
}
