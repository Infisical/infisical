package egress

import (
	"context"
	"errors"
	"fmt"
	"net/netip"
	"sync"
	"time"
)

// ErrReserved is returned (wrapped) when a connection targets one of Infisical's own services.
// Its text is the message the TypeScript backend sends.
var ErrReserved = errors.New("The host belongs to a service that is in-use by Infisical, such as the Infisical database or Redis instance. You cannot use hosts that are in-use by Infisical.") //nolint:staticcheck // client-facing sentence

var privatePrefixes = mustPrefixes("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10", "fc00::/7")

func isPrivate(addr netip.Addr) bool {
	addr = addr.Unmap().WithZone("")
	for _, p := range privatePrefixes {
		if p.Contains(addr) {
			return true
		}
	}
	return false
}

// Resolver is the part of net.Resolver that ReservedHosts needs.
type Resolver interface {
	LookupNetIP(ctx context.Context, network, host string) ([]netip.Addr, error)
}

// reservedLookupMaxAge bounds how stale the addresses of Infisical's own hosts may be. They are
// configuration, not request state, so they are not resolved again on every connection.
const reservedLookupMaxAge = 30 * time.Second

// ReservedHosts are the hosts of Infisical's own database, read replicas, Redis and ClickHouse. A
// user must not be able to point a dynamic secret or an app connection at them, whatever the
// instance allows for internal addresses.
type ReservedHosts struct {
	hosts    []string
	resolver Resolver
	now      func() time.Time

	mu        sync.Mutex
	addrs     []netip.Addr
	expiresAt time.Time
}

// NewReservedHosts takes host names or IP literals; empty entries are ignored.
func NewReservedHosts(hosts []string, resolver Resolver) *ReservedHosts {
	kept := make([]string, 0, len(hosts))
	for _, host := range hosts {
		if host != "" {
			kept = append(kept, host)
		}
	}
	return &ReservedHosts{hosts: kept, resolver: resolver, now: time.Now}
}

func (r *ReservedHosts) resolve(ctx context.Context) ([]netip.Addr, error) {
	addrs := []netip.Addr{}
	for _, host := range r.hosts {
		if addr, err := netip.ParseAddr(host); err == nil {
			addrs = append(addrs, addr.Unmap().WithZone(""))
			continue
		}
		resolved, err := r.resolver.LookupNetIP(ctx, "ip", host)
		if err != nil {
			return nil, fmt.Errorf("egress: resolving Infisical's own host %s: %w", host, err)
		}
		for _, addr := range resolved {
			addrs = append(addrs, addr.Unmap().WithZone(""))
		}
	}
	return addrs, nil
}

// check fails closed: when Infisical's own hosts cannot be resolved and no earlier answer is
// held, the connection is refused rather than let through unchecked.
func (r *ReservedHosts) check(ctx context.Context, addr netip.Addr) error {
	r.mu.Lock()
	defer r.mu.Unlock()

	if r.addrs == nil || !r.expiresAt.After(r.now()) {
		addrs, err := r.resolve(ctx)
		switch {
		case err == nil:
			r.addrs, r.expiresAt = addrs, r.now().Add(reservedLookupMaxAge)
		case r.addrs == nil:
			return err
		}
	}

	addr = addr.Unmap().WithZone("")
	for _, reserved := range r.addrs {
		if reserved == addr {
			return fmt.Errorf("egress: %s: %w", addr, ErrReserved)
		}
	}
	return nil
}
