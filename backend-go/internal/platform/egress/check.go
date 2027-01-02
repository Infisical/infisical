package egress

import (
	"context"
	"net/netip"
)

// CheckAddr applies the policy to an address before anything connects to it, for a route that
// must refuse a host when it is saved. The dialer still checks every connection.
func (p Policy) CheckAddr(ctx context.Context, addr netip.Addr) error {
	return p.control(ctx, "", netip.AddrPortFrom(addr, 0).String(), nil)
}
