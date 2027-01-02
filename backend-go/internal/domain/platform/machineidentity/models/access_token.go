package models

import (
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/auth"
)

// MaxAccessTokenTTLSeconds is ten years: the longest TTL a token can be configured with.
const MaxAccessTokenTTLSeconds = 315_360_000

// Kept past a marker's computed expiry so clock drift between servers and a
// lagging replica cannot drop a marker before the last token it blocks has expired.
const revocationMarkerSkewSeconds = 300

// AccessTokenRecord is the identity_access_tokens row.
type AccessTokenRecord struct {
	ID                string
	IdentityID        string
	AuthMethod        auth.IdentityAuthMethod
	SubOrganizationID *string
	Name              *string
	TTL               int64
	MaxTTL            int64
	NumUses           int64
	NumUsesLimit      int64
	Period            int64
	LastUsedAt        *time.Time
	LastRenewedAt     *time.Time
	Revoked           bool
	ClientSecretID    *string
	CreatedAt         time.Time
	UpdatedAt         time.Time
	// Version is the row's Postgres xmin as read; empty until the row is stored.
	Version string
}

// AccessToken is one identity access token. Only Token Auth stores a row when it
// issues one (admins list and name them); every other method issues a JWT with
// an id and no row. Rows of tokens issued before JWTs carried their own claims
// are still read to renew and validate them.
type AccessToken struct{ r AccessTokenRecord }

// IssueAccessTokenInput describes a token being issued. TTL is the TTL the token
// is issued with (already capped), not the configured one.
type IssueAccessTokenInput struct {
	IdentityID        string
	AuthMethod        auth.IdentityAuthMethod
	SubOrganizationID *string
	TTL               int64
	MaxTTL            int64
	NumUsesLimit      int64
	Period            int64
	Name              *string
	// ClientSecretID is Universal Auth only: the client secret the identity logged in with.
	ClientSecretID *string
}

func IssueAccessToken(in IssueAccessTokenInput, now time.Time) *AccessToken {
	return &AccessToken{r: AccessTokenRecord{
		ID: uuid.NewString(), IdentityID: in.IdentityID, AuthMethod: in.AuthMethod,
		SubOrganizationID: in.SubOrganizationID, Name: in.Name, TTL: in.TTL, MaxTTL: in.MaxTTL,
		NumUsesLimit: in.NumUsesLimit, Period: in.Period, ClientSecretID: in.ClientSecretID,
		CreatedAt: now, UpdatedAt: now,
	}}
}

func RestoreAccessToken(r AccessTokenRecord) *AccessToken { return &AccessToken{r: r} }

// SingleIssuanceTTLCap is the longest one JWT of a token can be handed out for:
// its period or TTL, never above the ceiling.
func SingleIssuanceTTLCap(requestedTTL, period, ceilingSeconds int64) int64 {
	effective := requestedTTL
	if period > 0 {
		effective = period
	}
	if effective > 0 {
		return min(effective, ceilingSeconds)
	}
	return ceilingSeconds
}

// RevocationMarkerExpiryAt is a per-token marker's expiry for a token that can
// be presented until deadlineSeconds.
func RevocationMarkerExpiryAt(deadlineSeconds int64) time.Time {
	return time.Unix(deadlineSeconds+revocationMarkerSkewSeconds, 0).UTC()
}

func (t *AccessToken) ID() string                          { return t.r.ID }
func (t *AccessToken) IdentityID() string                  { return t.r.IdentityID }
func (t *AccessToken) AuthMethod() auth.IdentityAuthMethod { return t.r.AuthMethod }
func (t *AccessToken) SubOrganizationID() *string          { return t.r.SubOrganizationID }
func (t *AccessToken) Name() *string                       { return t.r.Name }
func (t *AccessToken) TTL() int64                          { return t.r.TTL }
func (t *AccessToken) MaxTTL() int64                       { return t.r.MaxTTL }
func (t *AccessToken) NumUsesLimit() int64                 { return t.r.NumUsesLimit }
func (t *AccessToken) Period() int64                       { return t.r.Period }
func (t *AccessToken) ClientSecretID() *string             { return t.r.ClientSecretID }
func (t *AccessToken) CreatedAt() time.Time                { return t.r.CreatedAt }
func (t *AccessToken) UpdatedAt() time.Time                { return t.r.UpdatedAt }
func (t *AccessToken) IsRevoked() bool                     { return t.r.Revoked }
func (t *AccessToken) Version() string                     { return t.r.Version }
func (t *AccessToken) Record() AccessTokenRecord           { return t.r }

// ScopeOrgID is the org whose scope the token carries: the sub-organization it
// was issued for, else the identity's own org.
func (t *AccessToken) ScopeOrgID(identityOrgID string) string {
	if t.r.SubOrganizationID != nil && *t.r.SubOrganizationID != "" {
		return *t.r.SubOrganizationID
	}
	return identityOrgID
}

// RevocationMarkerExpiry is how long a per-token marker must refuse this token
// when an admin revokes it by id, with no JWT in hand: one full issuance from
// now, capped at its max TTL from creation.
func (t *AccessToken) RevocationMarkerExpiry(ceilingSeconds int64, now time.Time) time.Time {
	deadline := now.Unix() + SingleIssuanceTTLCap(t.r.TTL, t.r.Period, ceilingSeconds)
	if t.r.MaxTTL > 0 {
		deadline = min(t.r.CreatedAt.Unix()+t.r.MaxTTL, deadline)
	}
	return RevocationMarkerExpiryAt(deadline)
}

func (t *AccessToken) Rename(name *string, now time.Time) {
	t.r.Name = name
	t.r.UpdatedAt = now
}

func (t *AccessToken) Revoke(now time.Time) {
	t.r.Revoked = true
	t.r.UpdatedAt = now
}
