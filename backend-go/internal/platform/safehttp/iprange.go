package safehttp

import "net/netip"

// TODO(port): http-middleware owns backend/src/lib/ip; use its range table once it lands.

type ipRange string

const (
	rangeUnicast         ipRange = "unicast"
	rangeUnspecified     ipRange = "unspecified"
	rangeBroadcast       ipRange = "broadcast"
	rangeMulticast       ipRange = "multicast"
	rangeLinkLocal       ipRange = "linkLocal"
	rangeLoopback        ipRange = "loopback"
	rangeCarrierGradeNAT ipRange = "carrierGradeNat"
	rangePrivate         ipRange = "private"
	rangeUniqueLocal     ipRange = "uniqueLocal"
	rangeIPv4Mapped      ipRange = "ipv4Mapped"
	rangeReserved        ipRange = "reserved"
)

type namedPrefix struct {
	name   ipRange
	prefix netip.Prefix
}

func prefixes(name ipRange, cidrs ...string) []namedPrefix {
	named := make([]namedPrefix, len(cidrs))
	for i, cidr := range cidrs {
		named[i] = namedPrefix{name: name, prefix: netip.MustParsePrefix(cidr)}
	}
	return named
}

func concat(groups ...[]namedPrefix) []namedPrefix {
	var all []namedPrefix
	for _, group := range groups {
		all = append(all, group...)
	}
	return all
}

// The first match wins, so the order is part of the classification.
var (
	ipv4Ranges = concat(
		prefixes(rangeUnspecified, "0.0.0.0/8"),
		prefixes(rangeBroadcast, "255.255.255.255/32"),
		prefixes(rangeMulticast, "224.0.0.0/4"),
		prefixes(rangeLinkLocal, "169.254.0.0/16"),
		prefixes(rangeLoopback, "127.0.0.0/8"),
		prefixes(rangeCarrierGradeNAT, "100.64.0.0/10"),
		prefixes(rangePrivate, "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"),
		prefixes(rangeReserved, "192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24", "198.18.0.0/15",
			"198.51.100.0/24", "203.0.113.0/24", "240.0.0.0/4"),
	)
	ipv6Ranges = concat(
		prefixes(rangeUnspecified, "::/128"),
		prefixes(rangeLoopback, "::1/128"),
		prefixes(rangeMulticast, "ff00::/8"),
		prefixes(rangeLinkLocal, "fe80::/10"),
		prefixes(rangeUniqueLocal, "fc00::/7"),
		// IPv4-mapped addresses would otherwise smuggle 127.0.0.1 in as ::ffff:127.0.0.1.
		prefixes(rangeIPv4Mapped, "::ffff:0:0/96"),
		// Documentation, benchmarking, discard, 6to4 and NAT64: the last two embed an IPv4 address.
		prefixes(rangeReserved, "2001:db8::/32", "2001:2::/48", "100::/64", "2002::/16", "64:ff9b::/96", "64:ff9b:1::/48"),
	)
)

func rangeOf(addr netip.Addr) ipRange {
	ranges := ipv6Ranges
	if addr.Is4() {
		ranges = ipv4Ranges
	}
	addr = addr.WithZone("")
	for _, named := range ranges {
		if named.prefix.Contains(addr) {
			return named.name
		}
	}
	return rangeUnicast
}

// isPrivateIP is true for every address that is not publicly routable unicast.
func isPrivateIP(addr netip.Addr) bool {
	return rangeOf(addr) != rangeUnicast
}
