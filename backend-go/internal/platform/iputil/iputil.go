// Package iputil ports backend/src/lib/ip: trusted-IP parsing and checks, and the
// address range classification used to refuse requests to private networks.
package iputil

import (
	"errors"
	"net/netip"
	"strconv"
	"strings"

	"github.com/infisical/api/internal/platform/errutil"
)

type IPType string

const (
	IPv4 IPType = "ipv4"
	IPv6 IPType = "ipv6"
)

// TrustedIP is one entry of a trusted-IP list as stored in the database.
// Prefix is nil for a single address.
type TrustedIP struct {
	IPAddress string `json:"ipAddress"`
	Type      IPType `json:"type"`
	Prefix    *int   `json:"prefix,omitempty"`
}

func typeOf(addr netip.Addr) IPType {
	if addr.Is4() {
		return IPv4
	}
	return IPv6
}

// parseAddr accepts what Node's net.isIP accepts: no zone, no IPv4-in-brackets.
func parseAddr(s string) (netip.Addr, bool) {
	addr, err := netip.ParseAddr(s)
	if err != nil || addr.Zone() != "" {
		return netip.Addr{}, false
	}
	return addr, true
}

// ExtractIPDetails returns the address and type of ip, plus the prefix when ip is a CIDR block.
func ExtractIPDetails(ip string) (TrustedIP, error) {
	if addr, ok := parseAddr(ip); ok {
		return TrustedIP{IPAddress: ip, Type: typeOf(addr)}, nil
	}
	network, prefixText, _ := strings.Cut(ip, "/")
	addr, ok := parseAddr(network)
	if !ok {
		return TrustedIP{}, errors.New("Failed to extract IP details") //nolint:staticcheck // ST1005: the TS message, shown to clients
	}
	prefix, err := strconv.Atoi(prefixText)
	if err != nil {
		return TrustedIP{}, errors.New("Failed to extract IP details") //nolint:staticcheck // ST1005: the TS message, shown to clients
	}
	return TrustedIP{IPAddress: network, Type: typeOf(addr), Prefix: &prefix}, nil
}

// IsValidCIDR reports whether cidr is an IPv4 or IPv6 network in CIDR notation.
func IsValidCIDR(cidr string) bool {
	network, prefixText, found := strings.Cut(cidr, "/")
	if !found || prefixText == "" {
		return false
	}
	addr, ok := parseAddr(network)
	if !ok {
		return false
	}
	prefix, err := strconv.Atoi(prefixText)
	if err != nil || prefix < 0 {
		return false
	}
	return prefix <= addr.BitLen()
}

func IsValidIP(ip string) bool {
	_, ok := parseAddr(ip)
	return ok
}

func IsValidIPOrCIDR(ip string) bool {
	if strings.Contains(ip, "/") {
		return IsValidCIDR(ip)
	}
	return IsValidIP(ip)
}

// CheckIPAgainstBlocklist returns a Forbidden error unless ipAddress matches one of
// trustedIPs. The TS name is kept; the list is an allowlist.
func CheckIPAgainstBlocklist(ipAddress string, trustedIPs []TrustedIP) error {
	denied := errutil.Forbidden("You are not allowed to access this resource from the current IP address")
	incoming, ok := parseAddr(ipAddress)
	if !ok {
		return errors.New("Failed to extract IP details") //nolint:staticcheck // ST1005: the TS message, shown to clients
	}
	for _, trusted := range trustedIPs {
		addr, ok := parseAddr(trusted.IPAddress)
		if !ok || typeOf(addr) != typeOf(incoming) {
			continue
		}
		if trusted.Prefix == nil {
			if addr == incoming {
				return nil
			}
			continue
		}
		network, err := addr.Prefix(*trusted.Prefix)
		if err == nil && network.Contains(incoming) {
			return nil
		}
	}
	return denied
}
