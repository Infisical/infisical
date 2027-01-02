package models

import (
	"time"

	"github.com/google/uuid"
)

// RevocationDenyReason is why a token is refused. The strings are frozen: the revocation verdict
// cache stores them and pods of the previous release read them.
type RevocationDenyReason string

const (
	DenyToken                 RevocationDenyReason = "token"
	DenyIdentity              RevocationDenyReason = "identity"
	DenyClientSecret          RevocationDenyReason = "client-secret"
	DenyAuthMethod            RevocationDenyReason = "auth-method"
	DenyOrgMembership         RevocationDenyReason = "org-membership"
	DenyOrgMembershipInactive RevocationDenyReason = "org-membership-inactive"
	DenyIdentityDisabled      RevocationDenyReason = "identity-disabled"
)

// IdentityDisabledScope is the scope of the marker a disabled identity holds. Never an auth
// method name, a client secret id or an org id.
const IdentityDisabledScope = "identity-disabled"

// IsReversible reports a deny that ends without a new token being issued (membership restored,
// identity enabled), so a cached verdict for it is trusted only while the revocation version holds.
func (r RevocationDenyReason) IsReversible() bool {
	return r == DenyOrgMembership || r == DenyOrgMembershipInactive || r == DenyIdentityDisabled
}

// Message is the refusal text after prefix ("Failed to authorize" or "Cannot renew").
func (r RevocationDenyReason) Message(prefix string) string {
	var suffix string
	switch r {
	case DenyToken:
		suffix = "token has been revoked"
	case DenyIdentity:
		suffix = "identity tokens have been revoked"
	case DenyClientSecret:
		suffix = "client secret has been revoked"
	case DenyAuthMethod:
		suffix = "auth method has been revoked"
	case DenyOrgMembership:
		suffix = "Identity is not a member of the organization"
	case DenyOrgMembershipInactive:
		suffix = "Identity organization membership is inactive"
	case DenyIdentityDisabled:
		suffix = IdentityDisabledMessage
	}
	return prefix + ": " + suffix
}

// RevocationMarkerRecord is a row of identity_access_token_revocations.
type RevocationMarkerRecord struct {
	// ID is the JWT jti for a per-token marker, the identity id for an identity-wide one, a random id for a scoped one.
	ID         string
	IdentityID uuid.UUID
	ExpiresAt  time.Time
	// RevokedAt is set on every marker but a per-token one: tokens issued before it are refused.
	RevokedAt *time.Time
	// Scope is nil for per-token and identity-wide markers, else a client secret id, an auth method or an org id.
	Scope     *string
	CreatedAt time.Time
	UpdatedAt time.Time
}

// RevocationMarker refuses identity access tokens until it expires. Every marker outlives the
// tokens it can block, so an expired one can be pruned.
type RevocationMarker struct {
	rec RevocationMarkerRecord
}

// NewTokenRevocation refuses one token by id. The caller computes the latest expiry of any JWT it must block.
func NewTokenRevocation(tokenID string, identityID uuid.UUID, expiresAt, now time.Time) RevocationMarker {
	return RevocationMarker{rec: RevocationMarkerRecord{
		ID: tokenID, IdentityID: identityID, ExpiresAt: expiresAt, CreatedAt: now, UpdatedAt: now,
	}}
}

// NewIdentityRevocation refuses every token of the identity issued before now. One per identity.
func NewIdentityRevocation(identityID uuid.UUID, maxTokenAgeSeconds int64, now time.Time) RevocationMarker {
	return RevocationMarker{rec: RevocationMarkerRecord{
		ID: identityID.String(), IdentityID: identityID,
		ExpiresAt: now.Add(time.Duration(maxTokenAgeSeconds) * time.Second),
		RevokedAt: &now, CreatedAt: now, UpdatedAt: now,
	}}
}

// NewScopedRevocation refuses the identity's tokens issued before now whose client secret, auth
// method or org matches scope. With IdentityDisabledScope it refuses every token, whenever issued.
func NewScopedRevocation(identityID uuid.UUID, scope string, maxTokenAgeSeconds int64, now time.Time) RevocationMarker {
	return RevocationMarker{rec: RevocationMarkerRecord{
		ID: uuid.NewString(), IdentityID: identityID,
		ExpiresAt: now.Add(time.Duration(maxTokenAgeSeconds) * time.Second),
		RevokedAt: &now, Scope: &scope, CreatedAt: now, UpdatedAt: now,
	}}
}

func RestoreRevocationMarker(rec RevocationMarkerRecord) RevocationMarker {
	return RevocationMarker{rec: rec}
}

func (m RevocationMarker) Record() RevocationMarkerRecord { return m.rec }
func (m RevocationMarker) IsExpired(now time.Time) bool   { return !m.rec.ExpiresAt.After(now) }

// RevocationCheckedToken is what markers are matched against.
type RevocationCheckedToken struct {
	TokenID        string
	IdentityID     uuid.UUID
	IssuedAtMs     int64
	ClientSecretID string
	AuthMethod     string
	OrgID          string
}

// DenyReasonFor returns "" when the marker does not refuse the token.
func (m RevocationMarker) DenyReasonFor(t RevocationCheckedToken) RevocationDenyReason {
	revokedAt := m.rec.CreatedAt
	if m.rec.RevokedAt != nil {
		revokedAt = *m.rec.RevokedAt
	}
	issuedBefore := t.IssuedAtMs < revokedAt.UnixMilli()
	if m.rec.Scope == nil {
		if m.rec.ID == t.TokenID {
			return DenyToken
		}
		if m.rec.ID == t.IdentityID.String() && issuedBefore {
			return DenyIdentity
		}
		return ""
	}
	scope := *m.rec.Scope
	// Not compared with the issue time: a login racing the disable can sign its token just after the marker.
	if scope == IdentityDisabledScope {
		return DenyIdentityDisabled
	}
	if !issuedBefore {
		return ""
	}
	switch {
	case t.ClientSecretID != "" && scope == t.ClientSecretID:
		return DenyClientSecret
	case t.AuthMethod != "" && scope == t.AuthMethod:
		return DenyAuthMethod
	case t.OrgID != "" && scope == t.OrgID:
		return DenyOrgMembership
	}
	return ""
}

// FirstDenyReason is the first reason across the markers, in their order.
func FirstDenyReason(markers []RevocationMarker, t RevocationCheckedToken) RevocationDenyReason {
	for _, m := range markers {
		if reason := m.DenyReasonFor(t); reason != "" {
			return reason
		}
	}
	return ""
}
