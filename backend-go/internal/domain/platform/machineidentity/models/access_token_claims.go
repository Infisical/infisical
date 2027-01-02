package models

import (
	"crypto/sha256"
	"crypto/subtle"
	"crypto/x509"
	"encoding/base64"
	"encoding/pem"
	"net/url"
	"strings"
	"time"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// CertificateThumbprintClaim is the cnf member that binds a token to a client certificate (RFC 8705).
const CertificateThumbprintClaim = "x5t#S256"

// A uses counter outlives its JWT by this long, so a request racing the expiry still finds it.
const usesCounterGraceSeconds = 300

const (
	invalidClaimsMessage = "Invalid identity access token claims, please re-authenticate"
	maxAgeMessage        = "Identity access token exceeded max age, please re-authenticate"
)

// IdentityAuthDetails is what a login learned about the workload, copied into
// the JWT for permission templates and audit logs.
type IdentityAuthDetails struct {
	OIDC       *auth.AuthOIDC       `json:"oidc,omitempty"`
	Kubernetes *auth.AuthKubernetes `json:"kubernetes,omitempty"`
	AWS        *auth.AuthAWS        `json:"aws,omitempty"`
}

// AccessTokenJWTPayload is the claim set of an identity access token JWT as
// signed and as parsed. The TTL claims are copied into every renewed JWT so a
// renewal can recompute its caps without a token row, which only Token Auth writes.
// Pointers tell a missing claim from a zero one: a legacy token lacks them.
type AccessTokenJWTPayload struct {
	ID                    string              `json:"jti,omitempty"`
	IssuedAt              *int64              `json:"iat,omitempty"`
	ExpiresAt             *int64              `json:"exp,omitempty"`
	IdentityID            string              `json:"identityId"`
	IdentityName          *string             `json:"identityName,omitempty"`
	AuthMethod            string              `json:"authMethod,omitempty"`
	OrgID                 string              `json:"orgId,omitempty"`
	RootOrgID             *string             `json:"rootOrgId,omitempty"`
	ParentOrgID           *string             `json:"parentOrgId,omitempty"`
	NumUsesLimit          *int64              `json:"numUsesLimit,omitempty"`
	IPRestrictionEnabled  *bool               `json:"ipRestrictionEnabled,omitempty"`
	ClientSecretID        *string             `json:"clientSecretId"`
	IdentityAccessTokenID string              `json:"identityAccessTokenId"`
	AuthTokenType         string              `json:"authTokenType"`
	AccessTokenTTL        *int64              `json:"accessTokenTTL,omitempty"`
	AccessTokenMaxTTL     *int64              `json:"accessTokenMaxTTL,omitempty"`
	AccessTokenPeriod     *int64              `json:"accessTokenPeriod,omitempty"`
	CreationEpoch         *int64              `json:"creationEpoch,omitempty"`
	IdentityAuth          IdentityAuthDetails `json:"identityAuth"`
	Cnf                   map[string]string   `json:"cnf,omitempty"`
}

// AssertIdentityAccessToken refuses a JWT of another token type.
func (p *AccessTokenJWTPayload) AssertIdentityAccessToken() error {
	if p.AuthTokenType != string(auth.AuthTokenTypeIdentityAccessToken) {
		return errutil.BadRequest("Token is not an identity access token")
	}
	return nil
}

// AssertCoreClaims checks the claims every accepted JWT carries.
func (p *AccessTokenJWTPayload) AssertCoreClaims() error {
	if p.IssuedAt == nil || p.IdentityID == "" || p.IdentityAccessTokenID == "" {
		return errutil.Unauthorized(invalidClaimsMessage)
	}
	return nil
}

// HasFullClaims reports a JWT signed with every claim it needs to authenticate
// and renew without reading Postgres.
func (p *AccessTokenJWTPayload) HasFullClaims() bool {
	return p.ID != "" && p.OrgID != "" && deref(p.RootOrgID) != "" && deref(p.ParentOrgID) != "" && p.AuthMethod != "" &&
		p.AccessTokenTTL != nil && p.AccessTokenMaxTTL != nil && p.AccessTokenPeriod != nil && p.CreationEpoch != nil
}

func deref[T any](p *T) T {
	var zero T
	if p == nil {
		return zero
	}
	return *p
}

// AccessTokenClaims is what an identity access token JWT carries, signed or presented. Immutable.
type AccessTokenClaims struct {
	tokenID               string
	identityAccessTokenID string
	identityID            string
	identityName          string
	authMethod            auth.IdentityAuthMethod
	orgID                 string
	rootOrgID             string
	parentOrgID           string
	clientSecretID        string
	numUsesLimit          int64
	ipRestricted          bool
	ttl, maxTTL, period   int64
	creationEpoch         int64
	identityAuth          IdentityAuthDetails
	cnf                   map[string]string
	issuedAt, expiresAt   *int64
}

// ClaimsForIssue are the claims of a token being issued now.
type ClaimsForIssue struct {
	Token        *AccessToken
	Policy       AccessTokenPolicy
	IdentityName string
	OrgID        string
	RootOrgID    string
	ParentOrgID  string
	IdentityAuth IdentityAuthDetails
	Cnf          map[string]string
}

func NewAccessTokenClaims(in ClaimsForIssue) AccessTokenClaims {
	ttl, maxTTL := in.Policy.RequestedTTLs()
	t := in.Token
	return AccessTokenClaims{
		tokenID: t.ID(), identityAccessTokenID: t.ID(), identityID: t.IdentityID(), identityName: in.IdentityName,
		authMethod: t.AuthMethod(), orgID: in.OrgID, rootOrgID: in.RootOrgID, parentOrgID: in.ParentOrgID,
		clientSecretID: deref(t.ClientSecretID()), numUsesLimit: t.NumUsesLimit(), ipRestricted: in.Policy.RestrictsIPs(),
		ttl: ttl, maxTTL: maxTTL, period: t.Period(), creationEpoch: t.CreatedAt().Unix(),
		identityAuth: in.IdentityAuth, cnf: in.Cnf,
	}
}

// ClaimsFromFullPayload reads a JWT for which HasFullClaims holds.
func ClaimsFromFullPayload(p *AccessTokenJWTPayload) AccessTokenClaims {
	return AccessTokenClaims{
		tokenID: p.ID, identityAccessTokenID: p.IdentityAccessTokenID, identityID: p.IdentityID, identityName: deref(p.IdentityName),
		authMethod: auth.IdentityAuthMethod(p.AuthMethod), orgID: p.OrgID, rootOrgID: deref(p.RootOrgID), parentOrgID: deref(p.ParentOrgID),
		clientSecretID: deref(p.ClientSecretID), numUsesLimit: deref(p.NumUsesLimit), ipRestricted: deref(p.IPRestrictionEnabled),
		ttl: *p.AccessTokenTTL, maxTTL: *p.AccessTokenMaxTTL, period: *p.AccessTokenPeriod, creationEpoch: *p.CreationEpoch,
		identityAuth: p.IdentityAuth, cnf: p.Cnf, issuedAt: p.IssuedAt, expiresAt: p.ExpiresAt,
	}
}

// LegacyTokenSource is what a JWT signed before tokens carried their own claims
// is completed with: its row and the identity's current name and orgs.
type LegacyTokenSource struct {
	Token *AccessToken
	// IdentityName is nil when the identity's name could not be read; the JWT's is kept.
	IdentityName *string
	ScopeOrgID   string
	RootOrgID    string
	ParentOrgID  string
}

func ClaimsFromLegacyToken(p *AccessTokenJWTPayload, src LegacyTokenSource) AccessTokenClaims {
	t := src.Token
	c := AccessTokenClaims{
		tokenID: p.ID, identityAccessTokenID: p.IdentityAccessTokenID, identityID: p.IdentityID,
		identityName: deref(p.IdentityName), authMethod: t.AuthMethod(), orgID: p.OrgID,
		rootOrgID: src.RootOrgID, parentOrgID: src.ParentOrgID, clientSecretID: deref(p.ClientSecretID),
		numUsesLimit: t.NumUsesLimit(), ipRestricted: deref(p.IPRestrictionEnabled),
		ttl: t.TTL(), maxTTL: t.MaxTTL(), period: t.Period(), creationEpoch: t.CreatedAt().Unix(),
		identityAuth: p.IdentityAuth, cnf: p.Cnf, issuedAt: p.IssuedAt, expiresAt: p.ExpiresAt,
	}
	if c.tokenID == "" {
		c.tokenID = p.IdentityAccessTokenID
	}
	if src.IdentityName != nil {
		c.identityName = *src.IdentityName
	}
	if c.orgID == "" {
		c.orgID = src.ScopeOrgID
	}
	if p.RootOrgID != nil {
		c.rootOrgID = *p.RootOrgID
	}
	if p.ParentOrgID != nil {
		c.parentOrgID = *p.ParentOrgID
	}
	if p.NumUsesLimit != nil {
		c.numUsesLimit = *p.NumUsesLimit
	}
	return c
}

// CappedTTL is the lifetime of one JWT: the requested TTL, the budget left
// before the max TTL from creation, and the server ceiling, whichever is least.
// A requested or max TTL of 0 does not cap. The result can be zero or negative
// once the max TTL is spent; the caller refuses then.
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

// UsesCounterTTL is how long a uses counter is kept for a JWT of the given lifetime.
func UsesCounterTTL(jwtTTLSeconds int64) int64 { return jwtTTLSeconds + usesCounterGraceSeconds }

// CertificateConfirmation is the cnf claim binding a token to a client certificate.
func CertificateConfirmation(certificateDER []byte) map[string]string {
	sum := sha256.Sum256(certificateDER)
	return map[string]string{CertificateThumbprintClaim: base64.RawURLEncoding.EncodeToString(sum[:])}
}

// AssertCertificateBinding refuses a certificate-bound token presented without
// the certificate it is bound to. clientCertificate is the proxy's header value.
func AssertCertificateBinding(cnf map[string]string, clientCertificate string, prefix DenyMessagePrefix) error {
	if cnf == nil {
		return nil
	}
	if clientCertificate == "" {
		return errutil.Unauthorized("%s: access token is bound to a client certificate, but no client certificate was presented. Send every request through the TLS-terminating proxy with the same client certificate", prefix)
	}
	leafDER := parsePresentedLeafCertificate(clientCertificate)
	if leafDER == nil {
		return errutil.Unauthorized("%s: the client certificate header could not be read. The TLS-terminating proxy must forward the certificate chain URL-encoded or in RFC 9440 form", prefix)
	}
	presented := CertificateConfirmation(leafDER)[CertificateThumbprintClaim]
	if subtle.ConstantTimeCompare([]byte(presented), []byte(cnf[CertificateThumbprintClaim])) != 1 {
		return errutil.Unauthorized("%s: the presented client certificate does not match the certificate the access token is bound to", prefix)
	}
	return nil
}

func parsePresentedLeafCertificate(clientCertificate string) []byte {
	decoded, err := url.PathUnescape(clientCertificate)
	if err != nil {
		return nil
	}
	start := strings.Index(decoded, "-----BEGIN CERTIFICATE-----")
	if start < 0 {
		return nil
	}
	block, _ := pem.Decode([]byte(decoded[start:]))
	if block == nil {
		return nil
	}
	cert, err := x509.ParseCertificate(block.Bytes)
	if err != nil {
		return nil
	}
	return cert.Raw
}

// AssertWithinLegacyMaxAge refuses a token signed without an exp once the max
// age has passed since the enforcement date.
func AssertWithinLegacyMaxAge(exp *int64, enforcedAt time.Time, maxAgeSeconds int64, now time.Time) error {
	if exp == nil && now.After(enforcedAt.Add(time.Duration(maxAgeSeconds)*time.Second)) {
		return errutil.Unauthorized(maxAgeMessage)
	}
	return nil
}

func (c AccessTokenClaims) TokenID() string                     { return c.tokenID }
func (c AccessTokenClaims) IdentityAccessTokenID() string       { return c.identityAccessTokenID }
func (c AccessTokenClaims) IdentityID() string                  { return c.identityID }
func (c AccessTokenClaims) IdentityName() string                { return c.identityName }
func (c AccessTokenClaims) AuthMethod() auth.IdentityAuthMethod { return c.authMethod }
func (c AccessTokenClaims) OrgID() string                       { return c.orgID }
func (c AccessTokenClaims) RootOrgID() string                   { return c.rootOrgID }
func (c AccessTokenClaims) ParentOrgID() string                 { return c.parentOrgID }
func (c AccessTokenClaims) NumUsesLimit() int64                 { return c.numUsesLimit }
func (c AccessTokenClaims) MaxTTL() int64                       { return c.maxTTL }
func (c AccessTokenClaims) IdentityAuth() IdentityAuthDetails   { return c.identityAuth }
func (c AccessTokenClaims) Cnf() map[string]string              { return c.cnf }
func (c AccessTokenClaims) ExpiresAt() *int64                   { return c.expiresAt }
func (c AccessTokenClaims) HasUsesLimit() bool                  { return c.numUsesLimit > 0 }

// RevocationCheck is what revocation markers are matched against.
func (c AccessTokenClaims) RevocationCheck() RevocationCheckedToken {
	return RevocationCheckedToken{
		TokenID: c.tokenID, IdentityID: c.identityID, IssuedAtMs: deref(c.issuedAt) * 1000,
		ClientSecretID: c.clientSecretID, AuthMethod: string(c.authMethod), OrgID: c.orgID,
	}
}

// IsExpired reports a presented JWT past its exp. A JWT without one never expires here.
func (c AccessTokenClaims) IsExpired(nowSeconds int64) bool {
	return c.expiresAt != nil && nowSeconds >= *c.expiresAt
}

// TTLAt is the lifetime of a JWT issued for these claims at nowSeconds. A
// periodic token lives one period and has no max TTL.
func (c AccessTokenClaims) TTLAt(nowSeconds, ceilingSeconds int64) int64 {
	if c.period > 0 {
		return CappedTTL(c.period, 0, c.creationEpoch, nowSeconds, ceilingSeconds)
	}
	return CappedTTL(c.ttl, c.maxTTL, c.creationEpoch, nowSeconds, ceilingSeconds)
}

// ReseededUsesCounterTTL is how long a uses counter rebuilt from Postgres must
// live: past the presented JWT and any JWT a renewal can still hand out.
func (c AccessTokenClaims) ReseededUsesCounterTTL(legacyEnforcedAt time.Time, ceilingSeconds, nowSeconds int64) int64 {
	presentedDeadline := legacyEnforcedAt.Unix() + ceilingSeconds
	if c.expiresAt != nil {
		presentedDeadline = *c.expiresAt
	}
	renewedDeadline := nowSeconds + ceilingSeconds
	if c.maxTTL > 0 {
		renewedDeadline = c.creationEpoch + c.maxTTL
	}
	latest := min(max(presentedDeadline, renewedDeadline)-nowSeconds, ceilingSeconds)
	return UsesCounterTTL(max(latest, 1))
}

// RevocationMarkerExpiry is how long a per-token marker must refuse this token
// when its holder revokes it: past this JWT and one renewal of it.
func (c AccessTokenClaims) RevocationMarkerExpiry(ceilingSeconds, nowSeconds int64) time.Time {
	legacyUpper := nowSeconds + ceilingSeconds
	if c.maxTTL > 0 {
		legacyUpper = c.creationEpoch + c.maxTTL
	}
	if c.expiresAt == nil {
		return time.Unix(legacyUpper, 0).UTC()
	}
	return RevocationMarkerExpiryAt(min(*c.expiresAt+SingleIssuanceTTLCap(c.ttl, c.period, ceilingSeconds), legacyUpper))
}

// JWTPayload is the claim set to sign. jti, iat and exp are set by the signer.
func (c AccessTokenClaims) JWTPayload() AccessTokenJWTPayload {
	p := AccessTokenJWTPayload{
		IdentityID: c.identityID, IdentityName: &c.identityName, AuthMethod: string(c.authMethod), OrgID: c.orgID,
		RootOrgID: &c.rootOrgID, ParentOrgID: &c.parentOrgID, ClientSecretID: &c.clientSecretID,
		IdentityAccessTokenID: c.identityAccessTokenID, IPRestrictionEnabled: &c.ipRestricted,
		AccessTokenTTL: &c.ttl, AccessTokenMaxTTL: &c.maxTTL, AccessTokenPeriod: &c.period, CreationEpoch: &c.creationEpoch,
		AuthTokenType: string(auth.AuthTokenTypeIdentityAccessToken), IdentityAuth: c.identityAuth, Cnf: c.cnf,
	}
	if c.numUsesLimit > 0 {
		p.NumUsesLimit = &c.numUsesLimit
	}
	return p
}
