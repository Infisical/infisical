package iputil

import (
	"net/netip"

	"github.com/infisical/api/internal/platform/errutil"
)

type namedRange struct {
	name     string
	prefixes []netip.Prefix
}

func prefixes(cidrs ...string) []netip.Prefix {
	out := make([]netip.Prefix, len(cidrs))
	for i, cidr := range cidrs {
		out[i] = netip.MustParsePrefix(cidr)
	}
	return out
}

// Order matters: the first matching range names the address.
var ipv4Ranges = []namedRange{
	{"unspecified", prefixes("0.0.0.0/8")},
	{"broadcast", prefixes("255.255.255.255/32")},
	{"multicast", prefixes("224.0.0.0/4")},
	{"linkLocal", prefixes("169.254.0.0/16")},
	{"loopback", prefixes("127.0.0.0/8")},
	{"carrierGradeNat", prefixes("100.64.0.0/10")},
	{"private", prefixes("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16")},
	{"reserved", prefixes("192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24", "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "240.0.0.0/4")},
}

var ipv6Ranges = []namedRange{
	{"unspecified", prefixes("::/128")},
	{"loopback", prefixes("::1/128")},
	{"multicast", prefixes("ff00::/8")},
	{"linkLocal", prefixes("fe80::/10")},
	{"uniqueLocal", prefixes("fc00::/7")},
	{"ipv4Mapped", prefixes("::ffff:0:0/96")},
	// documentation, benchmarking, discard, 6to4 and both NAT64 prefixes: the last three embed an IPv4 address.
	{"reserved", prefixes("2001:db8::/32", "2001:2::/48", "100::/64", "2002::/16", "64:ff9b::/96", "64:ff9b:1::/48")},
}

// Unicast is the range name of a public address.
const Unicast = "unicast"

// GetIPRange names the special-purpose range ip belongs to, or Unicast.
func GetIPRange(ip string) (string, error) {
	addr, ok := parseAddr(ip)
	if !ok {
		return "", errutil.BadRequest("Invalid IP address")
	}
	ranges := ipv4Ranges
	if addr.Is6() {
		ranges = ipv6Ranges
	}
	for _, r := range ranges {
		for _, prefix := range r.prefixes {
			if prefix.Contains(addr) {
				return r.name, nil
			}
		}
	}
	return Unicast, nil
}

func IsPrivateIP(ip string) (bool, error) {
	name, err := GetIPRange(ip)
	return name != Unicast, err
}
