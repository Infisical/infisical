package models

import (
	"time"

	"github.com/google/uuid"
)

// RevocationDenyReason is why a token is refused. Frozen strings: the revocation
// verdict cache stores them and pods of the previous release read them.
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

// IdentityDisabledScope is the scope of the marker a disabled identity holds.
const IdentityDisabledScope = "identity-disabled"

// DenyMessagePrefix starts a revocation refusal: authorizing a request or renewing a token.
type DenyMessagePrefix string

const (
	DenyPrefixAuthorize DenyMessagePrefix = "Failed to authorize"
	DenyPrefixRenew     DenyMessagePrefix = "Cannot renew"
)

// DenyMessage is the client-facing refusal for a reason.
func DenyMessage(reason RevocationDenyReason, prefix DenyMessagePrefix) string {
	var suffix string
	switch reason {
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
	return string(prefix) + ": " + suffix
}

// IsKnownDenyReason reports a reason this release can explain.
func IsKnownDenyReason(reason RevocationDenyReason) bool {
	switch reason {
	case DenyToken, DenyIdentity, DenyClientSecret, DenyAuthMethod, DenyOrgMembership, DenyOrgMembershipInactive, DenyIdentityDisabled:
		return true
	}
	return false
}

// IsMembershipReason reports a deny that re-adding or reactivating a membership undoes.
func IsMembershipReason(reason RevocationDenyReason) bool {
	return reason == DenyOrgMembership || reason == DenyOrgMembershipInactive
}

// IsReversibleReason reports a deny that ends without a new token being issued,
// so a cached verdict is trusted only while the identity's revocation version holds.
func IsReversibleReason(reason RevocationDenyReason) bool {
	return IsMembershipReason(reason) || reason == DenyIdentityDisabled
}

// RevocationCheckedToken is what the markers are matched against.
type RevocationCheckedToken struct {
	TokenID        string
	IdentityID     string
	IssuedAtMs     int64
	ClientSecretID string
	AuthMethod     string
	OrgID          string
}

// RevocationMarkerRecord is the identity_access_token_revocations row.
type RevocationMarkerRecord struct {
	// ID is the JWT jti for a per-token marker, the identity id for an identity-wide one, a random id for a scoped one.
	ID         string
	IdentityID string
	ExpiresAt  time.Time
	// RevokedAt is set on every marker but a per-token one: tokens issued before it are refused.
	RevokedAt *time.Time
	// Scope is nil for per-token and identity-wide markers. Otherwise a client secret id, an auth method or an org id.
	Scope     *string
	CreatedAt time.Time
	UpdatedAt time.Time
}

// RevocationMarker refuses identity access tokens until it expires. Every marker
// outlives the tokens it can block, so an expired marker can be pruned.
type RevocationMarker struct{ r RevocationMarkerRecord }

// NewTokenRevocation refuses one token by id. The caller computes the latest
// expiry of any JWT it must block.
func NewTokenRevocation(tokenID, identityID string, expiresAt, now time.Time) *RevocationMarker {
	return &RevocationMarker{r: RevocationMarkerRecord{ID: tokenID, IdentityID: identityID, ExpiresAt: expiresAt, CreatedAt: now, UpdatedAt: now}}
}

// NewIdentityRevocation refuses every token of the identity issued before now.
// One per identity: its id is the identity id.
func NewIdentityRevocation(identityID string, maxTokenAgeSeconds int64, now time.Time) *RevocationMarker {
	return &RevocationMarker{r: RevocationMarkerRecord{
		ID: identityID, IdentityID: identityID, ExpiresAt: now.Add(time.Duration(maxTokenAgeSeconds) * time.Second),
		RevokedAt: &now, CreatedAt: now, UpdatedAt: now,
	}}
}

// NewScopedRevocation refuses the identity's tokens issued before now whose
// client secret, auth method or org matches the scope.
func NewScopedRevocation(identityID, scope string, maxTokenAgeSeconds int64, now time.Time) *RevocationMarker {
	return &RevocationMarker{r: RevocationMarkerRecord{
		ID: uuid.NewString(), IdentityID: identityID, ExpiresAt: now.Add(time.Duration(maxTokenAgeSeconds) * time.Second),
		RevokedAt: &now, Scope: &scope, CreatedAt: now, UpdatedAt: now,
	}}
}

// NewDisabledIdentityRevocation refuses every token of the identity, whenever it
// was issued, until enabling the identity removes the marker.
func NewDisabledIdentityRevocation(identityID string, maxTokenAgeSeconds int64, now time.Time) *RevocationMarker {
	return NewScopedRevocation(identityID, IdentityDisabledScope, maxTokenAgeSeconds, now)
}

func RestoreRevocationMarker(r RevocationMarkerRecord) *RevocationMarker {
	return &RevocationMarker{r: r}
}

func (m *RevocationMarker) ID() string                     { return m.r.ID }
func (m *RevocationMarker) IdentityID() string             { return m.r.IdentityID }
func (m *RevocationMarker) ExpiresAt() time.Time           { return m.r.ExpiresAt }
func (m *RevocationMarker) RevokedAt() *time.Time          { return m.r.RevokedAt }
func (m *RevocationMarker) Scope() *string                 { return m.r.Scope }
func (m *RevocationMarker) Record() RevocationMarkerRecord { return m.r }
func (m *RevocationMarker) IsExpired(now time.Time) bool   { return !m.r.ExpiresAt.After(now) }

// DenyReasonFor returns why the marker refuses the token, or "" when it does not.
func (m *RevocationMarker) DenyReasonFor(t RevocationCheckedToken) RevocationDenyReason {
	revokedAt := m.r.CreatedAt
	if m.r.RevokedAt != nil {
		revokedAt = *m.r.RevokedAt
	}
	issuedBefore := t.IssuedAtMs < revokedAt.UnixMilli()
	if m.r.Scope == nil {
		if m.r.ID == t.TokenID {
			return DenyToken
		}
		if m.r.ID == t.IdentityID && issuedBefore {
			return DenyIdentity
		}
		return ""
	}
	scope := *m.r.Scope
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
func FirstDenyReason(markers []*RevocationMarker, t RevocationCheckedToken) RevocationDenyReason {
	for _, m := range markers {
		if reason := m.DenyReasonFor(t); reason != "" {
			return reason
		}
	}
	return ""
}
