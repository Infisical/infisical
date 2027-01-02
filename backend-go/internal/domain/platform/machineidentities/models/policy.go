// Package models holds machine identities, their access tokens and the auth method configs that
// issue them.
// Spec: backend/src/domains/platform/machine-identities/ce/models.
//
// Every auth method configures the same token settings (AccessTokenPolicy); a method's own model
// (TokenAuth, UniversalAuth, ...) adds what only that method has. Verification and issuance are
// split: a method decides whether a login is allowed, the access token service issues from the
// policy.
package models

import (
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/iputil"
)

// MaxAccessTokenTTLSeconds is ten years: the longest TTL a token can be configured with.
const MaxAccessTokenTTLSeconds = 315_360_000

// TrustedIPsSubject is the noun in the plan-restriction message. Universal Auth says
// "service token" for both of its lists.
type TrustedIPsSubject string

const (
	TrustedIPsSubjectAccessToken  TrustedIPsSubject = "access token"
	TrustedIPsSubjectServiceToken TrustedIPsSubject = "service token"
)

const ttlAboveMaxMessage = "Access token TTL cannot be greater than max TTL"

func isWildcardIP(ip string) bool { return ip == "0.0.0.0/0" || ip == "::/0" }

// PolicyRecord is the token settings as every auth method table stores them.
type PolicyRecord struct {
	TTL          int64
	MaxTTL       int64
	NumUsesLimit int64
	// Period is 0 for standard TTL and max TTL; above 0 the token is periodic and the period is its TTL.
	Period     int64
	TrustedIPs []iputil.TrustedIP
}

// AccessTokenPolicy is the token settings an auth method issues with. It is immutable: Update
// returns a new policy.
type AccessTokenPolicy struct {
	rec PolicyRecord
}

// NewAccessTokenPolicy refuses a TTL above a max TTL; a max TTL of 0 means no limit.
func NewAccessTokenPolicy(rec PolicyRecord) (AccessTokenPolicy, error) {
	if rec.MaxTTL > 0 && rec.TTL > rec.MaxTTL {
		return AccessTokenPolicy{}, errutil.BadRequest(ttlAboveMaxMessage)
	}
	return RestoreAccessTokenPolicy(rec), nil
}

// RestoreAccessTokenPolicy trusts stored settings.
func RestoreAccessTokenPolicy(rec PolicyRecord) AccessTokenPolicy {
	rec.TrustedIPs = append([]iputil.TrustedIP{}, rec.TrustedIPs...)
	return AccessTokenPolicy{rec: rec}
}

// ParseTrustedIPs parses the trusted IPs a caller sent, in order: per IP, the plan check first
// (the two wildcards are always allowed), then the format.
func ParseTrustedIPs(ips []string, ipAllowlistingAllowed bool, subject TrustedIPsSubject) ([]iputil.TrustedIP, error) {
	parsed := make([]iputil.TrustedIP, 0, len(ips))
	for _, ip := range ips {
		if !ipAllowlistingAllowed && !isWildcardIP(ip) {
			return nil, errutil.BadRequest(
				"Failed to add IP access range to %s due to plan restriction. Upgrade plan to add IP access range.", subject)
		}
		if !iputil.IsValidIPOrCIDR(ip) {
			return nil, errutil.BadRequest("The IP is not a valid IPv4, IPv6, or CIDR block")
		}
		details, err := iputil.ExtractIPDetails(ip)
		if err != nil {
			return nil, errutil.BadRequest("The IP is not a valid IPv4, IPv6, or CIDR block")
		}
		parsed = append(parsed, details)
	}
	return parsed, nil
}

// RestrictsIPs compares the stored address with the wildcard strings. A parsed wildcard is stored
// as "0.0.0.0" with prefix 0, so it still counts as restricting; the answer sets the token's
// ipRestrictionEnabled claim, which tokens already issued carry.
func RestrictsIPs(trustedIPs []iputil.TrustedIP) bool {
	for _, ip := range trustedIPs {
		if !isWildcardIP(ip.IPAddress) {
			return true
		}
	}
	return false
}

func (p AccessTokenPolicy) Record() PolicyRecord {
	rec := p.rec
	rec.TrustedIPs = append([]iputil.TrustedIP{}, rec.TrustedIPs...)
	return rec
}

func (p AccessTokenPolicy) IsPeriodic() bool   { return p.rec.Period > 0 }
func (p AccessTokenPolicy) RestrictsIPs() bool { return RestrictsIPs(p.rec.TrustedIPs) }

// RequestedTTLs is what issuance works from: a periodic token's TTL is its period and it has no
// max TTL.
func (p AccessTokenPolicy) RequestedTTLs() (ttl, maxTTL int64) {
	if p.IsPeriodic() {
		return p.rec.Period, 0
	}
	return p.rec.TTL, p.rec.MaxTTL
}

// PolicyChanges is a partial update: a nil field keeps its value.
type PolicyChanges struct {
	TTL          *int64
	MaxTTL       *int64
	NumUsesLimit *int64
	Period       *int64
	TrustedIPs   []iputil.TrustedIP // nil keeps the stored list
}

// Update applies changes. The TTL pair is checked only when the update sends a TTL or max TTL, so
// an update that leaves both out never trips over a stored pair.
func (p AccessTokenPolicy) Update(c PolicyChanges) (AccessTokenPolicy, error) {
	next := p.Record()
	if c.TTL != nil {
		next.TTL = *c.TTL
	}
	if c.MaxTTL != nil {
		next.MaxTTL = *c.MaxTTL
	}
	if (c.TTL != nil || c.MaxTTL != nil) && next.MaxTTL > 0 && next.TTL > next.MaxTTL {
		return AccessTokenPolicy{}, errutil.BadRequest(ttlAboveMaxMessage)
	}
	if c.NumUsesLimit != nil {
		next.NumUsesLimit = *c.NumUsesLimit
	}
	if c.Period != nil {
		next.Period = *c.Period
	}
	if c.TrustedIPs != nil {
		next.TrustedIPs = c.TrustedIPs
	}
	return RestoreAccessTokenPolicy(next), nil
}
