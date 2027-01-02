package models

import (
	"crypto/rand"
	"encoding/hex"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/crypto/password"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/iputil"
)

// AuthMethodRecord is what every auth method table stores beside the method's own columns.
type AuthMethodRecord struct {
	ID         uuid.UUID
	IdentityID uuid.UUID
	Policy     PolicyRecord
	CreatedAt  time.Time
	UpdatedAt  time.Time
	// Version is the row's Postgres xmin as read; empty until the row is stored.
	Version string
}

func newAuthMethodRecord(identityID uuid.UUID, policy AccessTokenPolicy, now time.Time) AuthMethodRecord {
	return AuthMethodRecord{ID: uuid.New(), IdentityID: identityID, Policy: policy.Record(), CreatedAt: now, UpdatedAt: now}
}

// TokenAuth is an identity's Token Auth config: only the token policy. Token Auth has no login;
// an admin creates its tokens.
type TokenAuth struct {
	rec AuthMethodRecord
}

func NewTokenAuth(identityID uuid.UUID, policy AccessTokenPolicy, now time.Time) *TokenAuth {
	return &TokenAuth{rec: newAuthMethodRecord(identityID, policy, now)}
}

func RestoreTokenAuth(rec AuthMethodRecord) *TokenAuth { return &TokenAuth{rec: rec} }

func (t *TokenAuth) Record() AuthMethodRecord  { return t.rec }
func (t *TokenAuth) ID() uuid.UUID             { return t.rec.ID }
func (t *TokenAuth) IdentityID() uuid.UUID     { return t.rec.IdentityID }
func (t *TokenAuth) Policy() AccessTokenPolicy { return RestoreAccessTokenPolicy(t.rec.Policy) }

func (t *TokenAuth) ChangePolicy(policy AccessTokenPolicy) { t.rec.Policy = policy.Record() }

// UniversalAuthRecord is a row of identity_universal_auths.
type UniversalAuthRecord struct {
	AuthMethodRecord
	ClientID               string
	ClientSecretTrustedIPs []iputil.TrustedIP
	Lockout                LockoutRecord
}

// UniversalAuth is an identity's Universal Auth config: a client ID, the IPs its client secrets
// may be used from, the token policy and the failed-login lockout.
type UniversalAuth struct {
	rec UniversalAuthRecord
}

func NewUniversalAuth(
	identityID uuid.UUID, policy AccessTokenPolicy, clientSecretTrustedIPs []iputil.TrustedIP, lockout LockoutRecord, now time.Time,
) *UniversalAuth {
	return &UniversalAuth{rec: UniversalAuthRecord{
		AuthMethodRecord:       newAuthMethodRecord(identityID, policy, now),
		ClientID:               uuid.NewString(),
		ClientSecretTrustedIPs: clientSecretTrustedIPs,
		Lockout:                lockout,
	}}
}

func RestoreUniversalAuth(rec UniversalAuthRecord) *UniversalAuth { return &UniversalAuth{rec: rec} }

func (u *UniversalAuth) Record() UniversalAuthRecord  { return u.rec }
func (u *UniversalAuth) ID() uuid.UUID                { return u.rec.ID }
func (u *UniversalAuth) IdentityID() uuid.UUID        { return u.rec.IdentityID }
func (u *UniversalAuth) ClientID() string             { return u.rec.ClientID }
func (u *UniversalAuth) Policy() AccessTokenPolicy    { return RestoreAccessTokenPolicy(u.rec.Policy) }
func (u *UniversalAuth) LockoutPolicy() LockoutPolicy { return RestoreLockoutPolicy(u.rec.Lockout) }

// LockoutSelector names one lockout counter: an identity, an auth method and a slug (the UA
// client ID, the LDAP username).
type LockoutSelector struct {
	IdentityID uuid.UUID
	AuthMethod auth.IdentityAuthMethod
	Slug       string
}

func (u *UniversalAuth) LockoutSelector() LockoutSelector {
	return LockoutSelector{IdentityID: u.rec.IdentityID, AuthMethod: auth.IdentityAuthMethodUniversal, Slug: u.rec.ClientID}
}

// AssertClientIPTrusted refuses a login from an address outside the client secret trusted IPs.
func (u *UniversalAuth) AssertClientIPTrusted(ipAddress string) error {
	return iputil.CheckIPAgainstBlocklist(ipAddress, u.rec.ClientSecretTrustedIPs)
}

// UniversalAuthChanges is a partial update: nil keeps the stored value.
type UniversalAuthChanges struct {
	ClientSecretTrustedIPs     []iputil.TrustedIP
	LockoutEnabled             *bool
	LockoutThreshold           *int
	LockoutDurationSeconds     *int
	LockoutCounterResetSeconds *int
}

func (u *UniversalAuth) Change(c UniversalAuthChanges, policy AccessTokenPolicy) {
	u.rec.Policy = policy.Record()
	if c.ClientSecretTrustedIPs != nil {
		u.rec.ClientSecretTrustedIPs = c.ClientSecretTrustedIPs
	}
	if c.LockoutEnabled != nil {
		u.rec.Lockout.Enabled = *c.LockoutEnabled
	}
	if c.LockoutThreshold != nil {
		u.rec.Lockout.Threshold = *c.LockoutThreshold
	}
	if c.LockoutDurationSeconds != nil {
		u.rec.Lockout.DurationSeconds = *c.LockoutDurationSeconds
	}
	if c.LockoutCounterResetSeconds != nil {
		u.rec.Lockout.CounterResetSeconds = *c.LockoutCounterResetSeconds
	}
}

const clientSecretPrefixLength = 4

// MaxClientSecretTTLSeconds is ten years.
const MaxClientSecretTTLSeconds = 315_360_000

// ClientSecretRecord is a row of identity_ua_client_secrets.
type ClientSecretRecord struct {
	ID              uuid.UUID
	UniversalAuthID uuid.UUID
	Description     string
	Prefix          string
	Hash            string
	LastUsedAt      *time.Time
	NumUses         int64
	NumUsesLimit    int64
	TTL             int64
	Revoked         bool
	CreatedAt       time.Time
	UpdatedAt       time.Time
}

// ClientSecret is one Universal Auth client secret. Only its hash is stored; the plaintext is
// returned once, by GenerateClientSecret.
type ClientSecret struct {
	rec ClientSecretRecord
}

type GenerateClientSecretInput struct {
	UniversalAuthID uuid.UUID
	Description     string
	NumUsesLimit    int64
	TTLSeconds      int64
	SaltRounds      int
}

func GenerateClientSecret(in GenerateClientSecretInput, now time.Time) (cs *ClientSecret, secret string, err error) {
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		return nil, "", errutil.InternalServer("Failed to generate client secret").WithErr(err)
	}
	secret = hex.EncodeToString(raw)
	hash, err := password.Hash(secret, in.SaltRounds)
	if err != nil {
		return nil, "", errutil.InternalServer("Failed to generate client secret").WithErr(err)
	}
	return &ClientSecret{rec: ClientSecretRecord{
		ID: uuid.New(), UniversalAuthID: in.UniversalAuthID, Description: in.Description,
		Prefix: ClientSecretPrefixOf(secret), Hash: hash, NumUsesLimit: in.NumUsesLimit, TTL: in.TTLSeconds,
		CreatedAt: now, UpdatedAt: now,
	}}, secret, nil
}

func RestoreClientSecret(rec ClientSecretRecord) *ClientSecret { return &ClientSecret{rec: rec} }

// ClientSecretPrefixOf is the part of a secret stored in clear, which narrows the hashes a login compares.
func ClientSecretPrefixOf(secret string) string {
	if len(secret) <= clientSecretPrefixLength {
		return secret
	}
	return secret[:clientSecretPrefixLength]
}

func (c *ClientSecret) Record() ClientSecretRecord { return c.rec }
func (c *ClientSecret) ID() uuid.UUID              { return c.rec.ID }
func (c *ClientSecret) IsRevoked() bool            { return c.rec.Revoked }
func (c *ClientSecret) HasUsesLimit() bool         { return c.rec.NumUsesLimit > 0 }

// DisplayName is how alerts and events name the secret.
func (c *ClientSecret) DisplayName() string {
	if c.rec.Description != "" {
		return c.rec.Description
	}
	return c.rec.Prefix
}

func (c *ClientSecret) Matches(secret string) bool {
	ok, err := password.Compare(secret, c.rec.Hash)
	return err == nil && ok
}

// ClientSecretRefusal is why a matching secret still cannot log in.
type ClientSecretRefusal struct {
	ReasonCode string
	Message    string
}

// LoginRefusal returns nil when the secret is neither expired nor out of uses.
func (c *ClientSecret) LoginRefusal(now time.Time) *ClientSecretRefusal {
	if c.rec.TTL > 0 && now.After(c.rec.CreatedAt.Add(time.Duration(c.rec.TTL)*time.Second)) {
		return &ClientSecretRefusal{ReasonCode: "client_secret_expired", Message: "Access denied due to expired client secret"}
	}
	if c.HasUsesLimit() && c.rec.NumUses >= c.rec.NumUsesLimit {
		return &ClientSecretRefusal{
			ReasonCode: "client_secret_usage_limit_reached",
			Message:    "Access denied due to client secret usage limit reached",
		}
	}
	return nil
}

func (c *ClientSecret) Revoke() { c.rec.Revoked = true }
