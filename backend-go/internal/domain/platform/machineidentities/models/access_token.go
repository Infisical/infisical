package models

import (
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/auth"
)

// revocationMarkerSkewSeconds is kept past a marker's computed expiry so clock drift between
// servers and a lagging replica cannot drop a marker before the last token it blocks has expired.
const revocationMarkerSkewSeconds = 300

// AccessTokenRecord is an identity access token as stored.
type AccessTokenRecord struct {
	ID         uuid.UUID
	IdentityID uuid.UUID
	AuthMethod auth.IdentityAuthMethod
	// SubOrganizationID is the sub-organization the token was issued for, when the identity logged in to one.
	SubOrganizationID *uuid.UUID
	// Name is Token Auth only: the name an admin gave the token.
	Name           *string
	TTL            int64
	MaxTTL         int64
	NumUses        int64
	NumUsesLimit   int64
	Period         int64
	LastUsedAt     *time.Time
	LastRenewedAt  *time.Time
	Revoked        bool
	ClientSecretID *uuid.UUID
	CreatedAt      time.Time
	UpdatedAt      time.Time
	// Version is the row's Postgres xmin as read; empty until the row is stored.
	Version string
}

// AccessToken is one identity access token. Only Token Auth stores a row when it issues one
// (admins list and name them); every other method issues a JWT with an id and no row. Rows of
// tokens issued before JWTs carried their own claims are still read to renew and validate them.
type AccessToken struct {
	rec AccessTokenRecord
}

// IssueAccessTokenInput is what issuing needs. TTL is the TTL the token is issued with (already
// capped), not the configured one.
type IssueAccessTokenInput struct {
	IdentityID        uuid.UUID
	AuthMethod        auth.IdentityAuthMethod
	SubOrganizationID *uuid.UUID
	TTL               int64
	MaxTTL            int64
	NumUsesLimit      int64
	Period            int64
	Name              *string
	ClientSecretID    *uuid.UUID
}

func IssueAccessToken(in IssueAccessTokenInput, now time.Time) *AccessToken {
	return &AccessToken{rec: AccessTokenRecord{
		ID: uuid.New(), IdentityID: in.IdentityID, AuthMethod: in.AuthMethod,
		SubOrganizationID: in.SubOrganizationID, Name: in.Name, TTL: in.TTL, MaxTTL: in.MaxTTL,
		NumUsesLimit: in.NumUsesLimit, Period: in.Period, ClientSecretID: in.ClientSecretID,
		CreatedAt: now, UpdatedAt: now,
	}}
}

func RestoreAccessToken(rec AccessTokenRecord) *AccessToken { return &AccessToken{rec: rec} }

func (t *AccessToken) Record() AccessTokenRecord { return t.rec }
func (t *AccessToken) ID() uuid.UUID             { return t.rec.ID }
func (t *AccessToken) IdentityID() uuid.UUID     { return t.rec.IdentityID }
func (t *AccessToken) IsRevoked() bool           { return t.rec.Revoked }

// ScopeOrgID is the org whose scope the token carries: the sub-organization it was issued for,
// else the identity's own org.
func (t *AccessToken) ScopeOrgID(identityOrgID uuid.UUID) uuid.UUID {
	if t.rec.SubOrganizationID != nil && *t.rec.SubOrganizationID != uuid.Nil {
		return *t.rec.SubOrganizationID
	}
	return identityOrgID
}

// SingleIssuanceTTLCap is the longest one JWT of a token can be handed out for: its period or TTL,
// never above the ceiling.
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

// RevocationMarkerExpiryAt is a per-token revocation marker's expiry for a token that can be
// presented until deadlineSeconds (Unix).
func RevocationMarkerExpiryAt(deadlineSeconds int64) time.Time {
	return time.Unix(deadlineSeconds+revocationMarkerSkewSeconds, 0).UTC()
}

// RevocationMarkerExpiry is how long a per-token marker must refuse this token when an admin
// revokes it by id, with no JWT in hand: one full issuance from now, capped at its max TTL from
// creation. The row's TTLs never change, so it covers any renewal.
func (t *AccessToken) RevocationMarkerExpiry(ceilingSeconds int64, now time.Time) time.Time {
	deadline := now.Unix() + SingleIssuanceTTLCap(t.rec.TTL, t.rec.Period, ceilingSeconds)
	if t.rec.MaxTTL > 0 {
		deadline = min(t.rec.CreatedAt.Unix()+t.rec.MaxTTL, deadline)
	}
	return RevocationMarkerExpiryAt(deadline)
}

func (t *AccessToken) Rename(name *string, now time.Time) {
	t.rec.Name = name
	t.rec.UpdatedAt = now
}

func (t *AccessToken) Revoke(now time.Time) {
	t.rec.Revoked = true
	t.rec.UpdatedAt = now
}
