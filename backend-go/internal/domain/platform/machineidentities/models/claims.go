package models

import (
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// usesCounterGraceSeconds is kept past a JWT's own expiry so the uses counter outlives a request
// in flight: a counter that vanishes mid-request reads as lost and would be reseeded with a fresh budget.
const usesCounterGraceSeconds = 300

// Claims is what an identity access token JWT carries. TTL, MaxTTL and Period are the configured
// values, copied into every renewed JWT so a renewal can recompute its caps without a token row
// (only Token Auth writes one).
type Claims struct {
	// TokenID is the JWT jti; tokens signed before JWTs carried one fall back to AccessTokenID.
	TokenID              string
	AccessTokenID        string
	IdentityID           uuid.UUID
	IdentityName         string
	AuthMethod           auth.IdentityAuthMethod
	OrgID                string
	RootOrgID            string
	ParentOrgID          string
	ClientSecretID       string
	NumUsesLimit         int64
	IPRestrictionEnabled bool
	TTL                  int64
	MaxTTL               int64
	Period               int64
	// CreationEpoch anchors the max TTL across renewals; iat is restamped on every renewal and cannot.
	CreationEpoch int64
	// IdentityAuth is the method's login details (OIDC claims, Kubernetes service account, AWS
	// caller), carried verbatim as the identityAuth claim.
	IdentityAuth map[string]any
	// CertificateThumbprint is the cnf x5t#S256 claim binding the token to a client certificate; "" when unbound.
	CertificateThumbprint string
	// IssuedAt is 0 for claims not signed yet.
	IssuedAt int64
	// ExpiresAt is 0 for claims not signed yet and for tokens signed without an exp.
	ExpiresAt int64
}

// IssueScope is the org scope a token is issued for.
type IssueScope struct {
	OrgID       string
	RootOrgID   string
	ParentOrgID string
}

// ClaimsForIssue builds the claims of a token being issued.
func ClaimsForIssue(
	token *AccessToken, policy AccessTokenPolicy, identityName string, scope IssueScope,
	identityAuth map[string]any, certificateThumbprint string,
) Claims {
	ttl, maxTTL := policy.RequestedTTLs()
	rec := token.Record()
	clientSecretID := ""
	if rec.ClientSecretID != nil {
		clientSecretID = rec.ClientSecretID.String()
	}
	if identityAuth == nil {
		identityAuth = map[string]any{}
	}
	return Claims{
		TokenID: rec.ID.String(), AccessTokenID: rec.ID.String(), IdentityID: rec.IdentityID,
		IdentityName: identityName, AuthMethod: rec.AuthMethod,
		OrgID: scope.OrgID, RootOrgID: scope.RootOrgID, ParentOrgID: scope.ParentOrgID,
		ClientSecretID: clientSecretID, NumUsesLimit: rec.NumUsesLimit,
		IPRestrictionEnabled: policy.RestrictsIPs(), TTL: ttl, MaxTTL: maxTTL, Period: rec.Period,
		CreationEpoch: rec.CreatedAt.Unix(), IdentityAuth: identityAuth, CertificateThumbprint: certificateThumbprint,
	}
}

// CappedTTL is the lifetime of one JWT: the soonest of the configured TTL (0 is uncapped), what is
// left of the max TTL since creation (0 is uncapped), and the ceiling every JWT is held to. At or
// below 0 the max TTL is spent.
func CappedTTL(requestedTTL, maxTTL, creationEpoch, nowSeconds, ceilingSeconds int64) int64 {
	ttl := ceilingSeconds
	if requestedTTL > 0 {
		ttl = min(ttl, requestedTTL)
	}
	if maxTTL > 0 {
		ttl = min(ttl, creationEpoch+maxTTL-nowSeconds)
	}
	return ttl
}

// UsesCounterTTL is how long a fresh uses counter lives for a JWT that expires in jwtTTLSeconds.
func UsesCounterTTL(jwtTTLSeconds int64) time.Duration {
	return time.Duration(jwtTTLSeconds+usesCounterGraceSeconds) * time.Second
}

func (c Claims) HasUsesLimit() bool { return c.NumUsesLimit > 0 }

func (c Claims) RevocationCheck() RevocationCheckedToken {
	return RevocationCheckedToken{
		TokenID: c.TokenID, IdentityID: c.IdentityID, IssuedAtMs: c.IssuedAt * 1000,
		ClientSecretID: c.ClientSecretID, AuthMethod: string(c.AuthMethod), OrgID: c.OrgID,
	}
}

// AssertNotExpired refuses a JWT that was verified earlier in the request and has expired since.
func (c Claims) AssertNotExpired(nowSeconds int64) error {
	if c.ExpiresAt != 0 && nowSeconds >= c.ExpiresAt {
		return errutil.Unauthorized("jwt expired").WithName("TokenExpiredError")
	}
	return nil
}

// TTLAt is the lifetime of a JWT signed now with these claims.
func (c Claims) TTLAt(nowSeconds, ceilingSeconds int64) int64 {
	if c.Period > 0 {
		return CappedTTL(c.Period, 0, c.CreationEpoch, nowSeconds, ceilingSeconds)
	}
	return CappedTTL(c.TTL, c.MaxTTL, c.CreationEpoch, nowSeconds, ceilingSeconds)
}

// RevocationMarkerExpiry is how long the marker lasts when a token revokes itself: until just
// after the token would expire on its own, plus one issuance for a renewal that slips in during
// replica lag. A token with no exp falls back to its legacy deadline.
func (c Claims) RevocationMarkerExpiry(ceilingSeconds, nowSeconds int64) time.Time {
	legacyUpper := nowSeconds + ceilingSeconds
	if c.MaxTTL > 0 {
		legacyUpper = c.CreationEpoch + c.MaxTTL
	}
	if c.ExpiresAt == 0 {
		return time.Unix(legacyUpper, 0).UTC()
	}
	issuanceCap := SingleIssuanceTTLCap(c.TTL, c.Period, ceilingSeconds)
	return RevocationMarkerExpiryAt(min(c.ExpiresAt+issuanceCap, legacyUpper))
}
