package kubernetes

import (
	"context"
	"net"
	"net/netip"
	"net/url"
	"strings"

	"github.com/infisical/api/internal/platform/errutil"
)

const privateAddressRefusedMessage = "Local IPs not allowed as URL"

// hostPolicy decides which addresses Infisical may dial on an operator's
// say-so (lib/validator blockLocalAndPrivateIpAddresses and safeRequest).
// TODO(port): config-env owns lib/validator; it also refuses Infisical's own
// database and Redis hosts (verifyHostInputValidity), which is not checked here.
type hostPolicy struct {
	developmentMode bool
	allowInternal   bool
	lookup          func(ctx context.Context, host string) ([]net.IP, error)
}

// Ranges of lib/ip/ipRange.ts: nothing in them is reachable over the public internet.
var privateRanges = mustPrefixes(
	"0.0.0.0/8", "255.255.255.255/32", "224.0.0.0/4", "169.254.0.0/16", "127.0.0.0/8", "100.64.0.0/10",
	"10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16",
	"192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24", "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "240.0.0.0/4",
	"::/128", "::1/128", "ff00::/8", "fe80::/10", "fc00::/7", "::ffff:0:0/96",
	"2001:db8::/32", "2001:2::/48", "100::/64", "2002::/16", "64:ff9b::/96", "64:ff9b:1::/48",
)

func mustPrefixes(cidrs ...string) []netip.Prefix {
	prefixes := make([]netip.Prefix, 0, len(cidrs))
	for _, cidr := range cidrs {
		prefixes = append(prefixes, netip.MustParsePrefix(cidr))
	}
	return prefixes
}

func isPrivateIP(ip net.IP) bool {
	// net.IP holds an IPv4 address in its IPv4-mapped IPv6 form, so it is judged as the IPv4 address it reaches;
	// left mapped, every IPv4 address would fall in ::ffff:0:0/96.
	if v4 := ip.To4(); v4 != nil {
		ip = v4
	}
	addr, ok := netip.AddrFromSlice(ip)
	if !ok {
		return true
	}
	for _, prefix := range privateRanges {
		if prefix.Contains(addr) {
			return true
		}
	}
	return false
}

// resolvePublic resolves the URL's host and refuses a private or internal
// address with a 400. It returns the addresses to connect to, or none when
// the policy does not restrict them.
func (p *hostPolicy) resolvePublic(ctx context.Context, target *url.URL) ([]net.IP, error) {
	if p.developmentMode {
		return nil, nil
	}
	if target.User != nil {
		return nil, errutil.BadRequest("URLs with user credentials (e.g., user:pass@) are not allowed")
	}
	host := strings.TrimSuffix(target.Hostname(), ".")

	var addresses []net.IP
	if ip := net.ParseIP(host); ip != nil {
		addresses = []net.IP{ip}
	} else {
		if !p.allowInternal && (host == "localhost" || host == "host.docker.internal") {
			return nil, errutil.BadRequest(privateAddressRefusedMessage)
		}
		resolved, err := p.lookup(ctx, host)
		if err != nil {
			return nil, transportFailure(err)
		}
		if len(resolved) == 0 {
			return nil, errutil.BadRequest("Could not resolve hostname to any IP address")
		}
		addresses = resolved
	}
	if !p.allowInternal {
		for _, ip := range addresses {
			if isPrivateIP(ip) {
				return nil, errutil.BadRequest(privateAddressRefusedMessage)
			}
		}
	}
	return addresses, nil
}

func lookupIPs(ctx context.Context, host string) ([]net.IP, error) {
	found, err := net.DefaultResolver.LookupIPAddr(ctx, host)
	if err != nil {
		return nil, err
	}
	ips := make([]net.IP, 0, len(found))
	for _, addr := range found {
		ips = append(ips, addr.IP)
	}
	return ips, nil
}
