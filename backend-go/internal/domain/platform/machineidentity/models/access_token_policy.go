package models

import (
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/iputil"
)

// TrustedIPsSubject is the noun in the plan-restriction message. Universal Auth
// says "service token" for both of its lists.
type TrustedIPsSubject string

const (
	TrustedIPsSubjectAccessToken  TrustedIPsSubject = "access token"
	TrustedIPsSubjectServiceToken TrustedIPsSubject = "service token"
)

const (
	ttlAboveMaxMessage = "Access token TTL cannot be greater than max TTL"
	invalidIPMessage   = "The IP is not a valid IPv4, IPv6, or CIDR block"
	untrustedIPMessage = "You are not allowed to access this resource from the current IP address"
)

func isWildcardIP(ip string) bool { return ip == "0.0.0.0/0" || ip == "::/0" }

// AccessTokenPolicyRecord is the stored shape of a policy.
type AccessTokenPolicyRecord struct {
	TTL          int64
	MaxTTL       int64
	NumUsesLimit int64
	// Period is 0 for a standard TTL and max TTL; above 0 the token is periodic and the period is its TTL.
	Period     int64
	TrustedIPs []iputil.TrustedIP
}

// AccessTokenPolicy is the token settings every auth method configures.
// Immutable: Update returns a new policy.
type AccessTokenPolicy struct {
	ttl, maxTTL, numUsesLimit, period int64
	trustedIPs                        []iputil.TrustedIP
}

func NewAccessTokenPolicy(r AccessTokenPolicyRecord) (AccessTokenPolicy, error) {
	if r.MaxTTL > 0 && r.TTL > r.MaxTTL {
		return AccessTokenPolicy{}, errutil.BadRequest(ttlAboveMaxMessage)
	}
	return RestoreAccessTokenPolicy(r), nil
}

func RestoreAccessTokenPolicy(r AccessTokenPolicyRecord) AccessTokenPolicy {
	return AccessTokenPolicy{
		ttl: r.TTL, maxTTL: r.MaxTTL, numUsesLimit: r.NumUsesLimit, period: r.Period,
		trustedIPs: append([]iputil.TrustedIP(nil), r.TrustedIPs...),
	}
}

// ParseTrustedIPs parses the trusted IPs a caller sent, in order: per IP the
// plan check first (the two wildcards are always allowed), then the format.
func ParseTrustedIPs(ips []string, ipAllowlistingAllowed bool, subject TrustedIPsSubject) ([]iputil.TrustedIP, error) {
	parsed := make([]iputil.TrustedIP, 0, len(ips))
	for _, ip := range ips {
		if !ipAllowlistingAllowed && !isWildcardIP(ip) {
			return nil, errutil.BadRequest("Failed to add IP access range to %s due to plan restriction. Upgrade plan to add IP access range.", subject)
		}
		if !iputil.IsValidIPOrCIDR(ip) {
			return nil, errutil.BadRequest(invalidIPMessage)
		}
		details, err := iputil.ExtractIPDetails(ip)
		if err != nil {
			return nil, errutil.BadRequest(invalidIPMessage)
		}
		parsed = append(parsed, details)
	}
	return parsed, nil
}

// RestrictsIPs compares the stored address with the wildcard strings. A stored
// wildcard is "0.0.0.0" with prefix 0, so a parsed wildcard still counts as
// restricting; the answer sets the token's ipRestrictionEnabled claim and
// clients of the previous release rely on it.
func RestrictsIPs(trustedIPs []iputil.TrustedIP) bool {
	for _, ip := range trustedIPs {
		if !isWildcardIP(ip.IPAddress) {
			return true
		}
	}
	return false
}

// AssertIPTrusted refuses an address outside the trusted list.
func AssertIPTrusted(ipAddress string, trustedIPs []iputil.TrustedIP) error {
	if err := iputil.CheckIPAgainstBlocklist(ipAddress, trustedIPs); err != nil {
		return errutil.Forbidden(untrustedIPMessage).WithErr(err)
	}
	return nil
}

func (p AccessTokenPolicy) TTL() int64          { return p.ttl }
func (p AccessTokenPolicy) MaxTTL() int64       { return p.maxTTL }
func (p AccessTokenPolicy) NumUsesLimit() int64 { return p.numUsesLimit }
func (p AccessTokenPolicy) Period() int64       { return p.period }
func (p AccessTokenPolicy) TrustedIPs() []iputil.TrustedIP {
	return append([]iputil.TrustedIP(nil), p.trustedIPs...)
}
func (p AccessTokenPolicy) IsPeriodic() bool   { return p.period > 0 }
func (p AccessTokenPolicy) RestrictsIPs() bool { return RestrictsIPs(p.trustedIPs) }

// RequestedTTLs is what issuance works from: a periodic token's TTL is its
// period and it has no max TTL.
func (p AccessTokenPolicy) RequestedTTLs() (ttl, maxTTL int64) {
	if p.IsPeriodic() {
		return p.period, 0
	}
	return p.ttl, p.maxTTL
}

// AccessTokenPolicyChanges is a partial update; a nil field keeps its value.
type AccessTokenPolicyChanges struct {
	TTL, MaxTTL, NumUsesLimit, Period *int64
	TrustedIPs                        *[]iputil.TrustedIP
}

// Update applies a partial update. The TTL pair is checked only when the update
// sends a TTL or a max TTL, so one that leaves both out never trips over a stored pair.
func (p AccessTokenPolicy) Update(c AccessTokenPolicyChanges) (AccessTokenPolicy, error) {
	next := RestoreAccessTokenPolicy(p.Record())
	if c.TTL != nil {
		next.ttl = *c.TTL
	}
	if c.MaxTTL != nil {
		next.maxTTL = *c.MaxTTL
	}
	if (c.TTL != nil || c.MaxTTL != nil) && next.maxTTL > 0 && next.ttl > next.maxTTL {
		return AccessTokenPolicy{}, errutil.BadRequest(ttlAboveMaxMessage)
	}
	if c.NumUsesLimit != nil {
		next.numUsesLimit = *c.NumUsesLimit
	}
	if c.Period != nil {
		next.period = *c.Period
	}
	if c.TrustedIPs != nil {
		next.trustedIPs = append([]iputil.TrustedIP(nil), (*c.TrustedIPs)...)
	}
	return next, nil
}

func (p AccessTokenPolicy) Record() AccessTokenPolicyRecord {
	return AccessTokenPolicyRecord{TTL: p.ttl, MaxTTL: p.maxTTL, NumUsesLimit: p.numUsesLimit, Period: p.period, TrustedIPs: p.TrustedIPs()}
}
