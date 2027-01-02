// Package safehttp guards the connections Infisical opens to hosts a user chose: webhooks, app
// connections, dynamic secret providers, JWKS URLs. A host is resolved once, every address is
// checked (not private, not Infisical's own database or Redis), and the connection is then made
// only to the checked addresses, so a second DNS answer cannot redirect it (DNS rebinding).
//
// Guard holds the checks; Client sends HTTP requests through them. The TypeScript backend does the
// same with per-host http.Agents carrying a pinned lookup; here the checked addresses travel in the
// request context to a dialer that connects to nothing else.
package safehttp

import (
	"context"
	"fmt"
	"log/slog"
	"net"
	"net/netip"
	"net/url"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/infisical/api/internal/platform/config"
	"github.com/infisical/api/internal/platform/errutil"
)

// PrivateAddressRefusedMessage is exported so a caller can tell this refusal, which retrying
// never fixes, from a failure that might pass.
const PrivateAddressRefusedMessage = "Local IPs not allowed as URL"

// Resolver is the part of net.Resolver the guard needs.
type Resolver interface {
	LookupNetIP(ctx context.Context, network, host string) ([]netip.Addr, error)
}

// Settings are the instance settings that decide what may be reached.
type Settings struct {
	IsDevelopmentMode            bool
	IsTestMode                   bool
	IsCloud                      bool
	AllowInternalIPConnections   bool
	DynamicSecretAllowInternalIP bool
	// ForceDirectEgress ignores an ambient HTTP(S)_PROXY, which would resolve the target itself.
	ForceDirectEgress bool
	// ReservedHosts are the hosts of Infisical's own database, replicas, Redis and ClickHouse.
	ReservedHosts []string
}

func SettingsFromConfig(cfg *config.Config) Settings {
	dbHost := cfg.DBHost
	if dbHost == "" {
		dbHost = hostOfURL(cfg.DBConnectionURI)
	}
	reserved := make([]string, 0, len(cfg.DBReadReplicas)+4)
	reserved = append(reserved, dbHost)
	for _, replica := range cfg.DBReadReplicas {
		reserved = append(reserved, hostOfURL(replica.DBConnectionURI))
	}
	reserved = append(reserved, hostOfURL(cfg.RedisURL), hostOfURL(cfg.ClickhouseURL), hostOfURL(cfg.AuditLogsDBConnectionURI))

	return Settings{
		IsDevelopmentMode:            cfg.IsDevelopmentMode,
		IsTestMode:                   cfg.IsTestMode,
		IsCloud:                      cfg.IsCloud,
		AllowInternalIPConnections:   cfg.AllowInternalIPConnections,
		DynamicSecretAllowInternalIP: cfg.DynamicSecretAllowInternalIP,
		ForceDirectEgress:            cfg.SafeRequestForceDirectEgress,
		ReservedHosts:                slices.DeleteFunc(reserved, func(host string) bool { return host == "" }),
	}
}

func hostOfURL(raw string) string {
	if raw == "" {
		return ""
	}
	parsed, err := url.Parse(raw)
	if err != nil {
		return ""
	}
	return parsed.Hostname()
}

type Guard struct {
	logger   *slog.Logger
	settings Settings
	resolver Resolver
	now      func() time.Time

	mu                sync.Mutex
	reservedIPs       []netip.Addr
	reservedExpiresAt time.Time
}

func NewGuard(logger *slog.Logger, settings Settings, resolver Resolver) *Guard {
	return &Guard{logger: logger, settings: settings, resolver: resolver, now: time.Now}
}

func (g *Guard) lookup(ctx context.Context, host string) ([]netip.Addr, error) {
	addrs, err := g.resolver.LookupNetIP(ctx, "ip", host)
	if err != nil {
		return nil, fmt.Errorf("resolving %s: %w", host, err)
	}
	for i, addr := range addrs {
		// A resolver may hand back an IPv4 address in its IPv6-mapped form; classify it as IPv4,
		// the way the answer arrives in the TypeScript backend.
		addrs[i] = addr.Unmap()
	}
	return addrs, nil
}

// parseIP reads an IP literal without unmapping it: ::ffff:127.0.0.1 typed by a user must stay
// recognizable as an IPv4-mapped address and be refused.
func parseIP(host string) (netip.Addr, bool) {
	addr, err := netip.ParseAddr(host)
	return addr, err == nil
}

func (g *Guard) resolveReservedIPs(ctx context.Context) ([]netip.Addr, error) {
	var reserved []netip.Addr
	for _, host := range g.settings.ReservedHosts {
		if addr, isIP := parseIP(host); isIP {
			reserved = append(reserved, addr)
			continue
		}
		addrs, err := g.lookup(ctx, host)
		if err != nil {
			return nil, err
		}
		reserved = append(reserved, addrs...)
	}
	return reserved, nil
}

// reservedIPsWithin reuses a lookup of Infisical's own hosts no older than maxAge. They are
// configuration, not request state, so a caller on a hot path need not resolve them every time.
func (g *Guard) reservedIPsWithin(ctx context.Context, maxAge time.Duration) ([]netip.Addr, error) {
	if maxAge <= 0 {
		return g.resolveReservedIPs(ctx)
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.reservedIPs != nil && g.reservedExpiresAt.After(g.now()) {
		return g.reservedIPs, nil
	}
	reserved, err := g.resolveReservedIPs(ctx)
	if err != nil {
		return nil, err
	}
	g.reservedIPs, g.reservedExpiresAt = reserved, g.now().Add(maxAge)
	return reserved, nil
}

func containsAny(haystack, needles []netip.Addr) bool {
	return slices.ContainsFunc(needles, func(addr netip.Addr) bool { return slices.Contains(haystack, addr) })
}

// HostCheck describes a host about to be dialed outside HTTP (a database, an LDAP server).
type HostCheck struct {
	Host string
	// IsDynamicSecret picks which environment variable the refusal message tells a self-hoster to set.
	IsDynamicSecret bool
	// IsGateway skips every check: the gateway, not Infisical, opens the connection.
	IsGateway bool
	// PreResolved are addresses the caller already resolved and checked for private ranges; only
	// the check against Infisical's own hosts runs on them.
	PreResolved       []netip.Addr
	ReservedIPsMaxAge time.Duration
}

func (g *Guard) selfHostHint(kind string, isDynamicSecret bool) string {
	if g.settings.IsCloud {
		return ""
	}
	variable := "'ALLOW_INTERNAL_IP_CONNECTIONS'"
	if isDynamicSecret {
		variable = "'DYNAMIC_SECRET_ALLOW_INTERNAL_IP'"
	}
	return fmt.Sprintf(" If you are self-hosting, you can allow %s IP addresses by setting the '%s' environment variable to 'true' on your instance.", kind, variable)
}

// CheckHost refuses private addresses (unless the instance allows them) and Infisical's own
// services, and returns the addresses to connect to. In development and test mode, and for gateway
// connections, it checks nothing and returns the host itself.
func (g *Guard) CheckHost(ctx context.Context, check HostCheck) ([]string, error) {
	if g.settings.IsDevelopmentMode || g.settings.IsTestMode || check.IsGateway {
		return []string{check.Host}, nil
	}

	reserved, err := g.reservedIPsWithin(ctx, check.ReservedIPsMaxAge)
	if err != nil {
		return nil, err
	}

	addrs := check.PreResolved
	if addrs == nil {
		allowInternal := g.settings.DynamicSecretAllowInternalIP || g.settings.AllowInternalIPConnections
		displayHost, _, _ := strings.Cut(strings.ToLower(check.Host), ":")

		if addr, isIP := parseIP(check.Host); isIP {
			addrs = []netip.Addr{addr}
		} else {
			if !allowInternal && (displayHost == "localhost" || displayHost == "host.docker.internal") {
				return nil, errutil.BadRequest("Local host IP addresses (%s) are not allowed.%s",
					displayHost, g.selfHostHint("local host", check.IsDynamicSecret))
			}
			if addrs, err = g.lookup(ctx, check.Host); err != nil {
				return nil, err
			}
		}
		if !allowInternal && slices.ContainsFunc(addrs, isPrivateIP) {
			return nil, errutil.BadRequest("Private IP addresses (%s) are not allowed.%s",
				displayHost, g.selfHostHint("private", check.IsDynamicSecret))
		}
	}

	if containsAny(reserved, addrs) {
		return nil, errutil.BadRequest("The host %s belongs to a service that is in-use by Infisical, such as the Infisical database or Redis instance. You cannot use hosts that are in-use by Infisical.", check.Host)
	}

	ips := make([]string, len(addrs))
	for i, addr := range addrs {
		ips[i] = addr.String()
	}
	return ips, nil
}

// CheckGatewayHost is for a gateway's own listen address. Private space is allowed, since a
// direct gateway lives on a private network. Everything else here would point the platform at
// itself or its link-local neighbors, including the cloud metadata endpoint on 169.254.0.0/16.
func (g *Guard) CheckGatewayHost(ctx context.Context, host string) error {
	if g.settings.IsDevelopmentMode || g.settings.IsTestMode {
		return nil
	}

	var addrs []netip.Addr
	if addr, isIP := parseIP(host); isIP {
		addrs = []netip.Addr{addr}
	} else {
		resolved, err := g.lookup(ctx, host)
		if err != nil {
			// A gateway is often registered before its DNS record exists.
			return nil //nolint:nilerr // an unresolvable host is accepted on purpose
		}
		addrs = resolved
	}

	for _, addr := range addrs {
		switch rangeOf(addr) {
		case rangeUnspecified, rangeBroadcast, rangeMulticast, rangeLinkLocal, rangeLoopback, rangeReserved, rangeIPv4Mapped:
			return errutil.BadRequest("The address %s cannot be dialed by Infisical. Use an address the Infisical instance can reach over your network.", addr)
		case rangeUnicast, rangeCarrierGradeNAT, rangePrivate, rangeUniqueLocal:
		}
	}

	reserved, err := g.resolveReservedIPs(ctx)
	if err != nil {
		return err
	}
	if containsAny(reserved, addrs) {
		return errutil.BadRequest("The host belongs to a service that is in-use by Infisical, such as the Infisical database or Redis instance. You cannot use hosts that are in-use by Infisical.")
	}
	return nil
}

// PinnedHost is a host name with the addresses that passed the checks.
type PinnedHost struct {
	Hostname string
	Addrs    []netip.Addr
}

func (p *PinnedHost) String() string {
	parts := make([]string, len(p.Addrs))
	for i, addr := range p.Addrs {
		family := 4
		if addr.Is6() {
			family = 6
		}
		parts[i] = fmt.Sprintf("%d:%s", family, addr)
	}
	return strings.Join(parts, ",")
}

type CheckOptions struct {
	// AllowPrivateIPs skips every check, for a target an admin configured as internal.
	AllowPrivateIPs bool
	// RequirePublicAddress refuses internal addresses even when ALLOW_INTERNAL_IP_CONNECTIONS is
	// on, for URLs an anonymous caller chose.
	RequirePublicAddress bool
	// Resolve replaces the guard's resolver, for callers that bound their lookups in time.
	Resolve           func(ctx context.Context, host string) ([]netip.Addr, error)
	ReservedIPsMaxAge time.Duration
}

// CheckURL validates the URL's host and resolves it in a single lookup. The returned addresses are
// the only ones the connection may use. It returns nil without an error when nothing is checked:
// AllowPrivateIPs, or development mode.
func (g *Guard) CheckURL(ctx context.Context, rawURL string, opts CheckOptions) (*PinnedHost, error) {
	if opts.AllowPrivateIPs || g.settings.IsDevelopmentMode {
		return nil, nil
	}
	allowInternal := g.settings.AllowInternalIPConnections && !opts.RequirePublicAddress

	parsed, err := url.Parse(rawURL)
	if err != nil || parsed.Host == "" {
		return nil, errutil.BadRequest("Invalid URL")
	}
	host := strings.TrimSuffix(parsed.Hostname(), ".")
	if parsed.User != nil {
		g.logger.WarnContext(ctx, "safehttp: rejecting URL with embedded credentials", slog.String("hostname", host))
		return nil, errutil.BadRequest("URLs with user credentials (e.g., user:pass@) are not allowed")
	}

	var addrs []netip.Addr
	if addr, isIP := parseIP(host); isIP {
		addrs = []netip.Addr{addr}
	} else {
		if !allowInternal && (host == "localhost" || host == "host.docker.internal") {
			g.logger.WarnContext(ctx, "safehttp: rejecting literal local hostname", slog.String("hostname", host))
			return nil, errutil.BadRequest(PrivateAddressRefusedMessage)
		}
		if opts.Resolve != nil {
			addrs, err = opts.Resolve(ctx, host)
		} else {
			addrs, err = g.lookup(ctx, host)
		}
		if err != nil {
			return nil, err
		}
		if len(addrs) == 0 {
			g.logger.WarnContext(ctx, "safehttp: DNS returned no addresses", slog.String("hostname", host))
			return nil, errutil.BadRequest("Could not resolve hostname to any IP address")
		}
	}

	pinned := &PinnedHost{Hostname: host, Addrs: addrs}
	if !allowInternal && slices.ContainsFunc(addrs, isPrivateIP) {
		g.logger.WarnContext(ctx, "safehttp: rejecting private/internal IP",
			slog.String("hostname", host), slog.String("entries", pinned.String()))
		return nil, errutil.BadRequest(PrivateAddressRefusedMessage)
	}

	if _, err := g.CheckHost(ctx, HostCheck{Host: host, PreResolved: addrs, ReservedIPsMaxAge: opts.ReservedIPsMaxAge}); err != nil {
		return nil, err
	}
	return pinned, nil
}

// CheckURLAddresses refuses a URL that resolves to a private address and returns what it resolved
// to. Unlike CheckURL it does not look at Infisical's own hosts and honors a per-call allowance.
// It returns nil in development mode and for gateway connections, where nothing is checked.
func (g *Guard) CheckURLAddresses(ctx context.Context, rawURL string, isGateway, allowInternalIP bool) ([]string, error) {
	if g.settings.IsDevelopmentMode || isGateway {
		return nil, nil
	}
	parsed, err := url.Parse(rawURL)
	if err != nil || parsed.Host == "" {
		return nil, errutil.BadRequest("Invalid URL")
	}
	if parsed.User != nil {
		return nil, errutil.BadRequest("URLs with user credentials (e.g., user:pass@) are not allowed")
	}
	allowInternal := allowInternalIP || g.settings.AllowInternalIPConnections
	host := parsed.Hostname()

	var addrs []netip.Addr
	if addr, isIP := parseIP(host); isIP {
		addrs = []netip.Addr{addr}
	} else {
		if !allowInternal && (host == "localhost" || host == "host.docker.internal") {
			return nil, errutil.BadRequest(PrivateAddressRefusedMessage)
		}
		if addrs, err = g.lookup(ctx, host); err != nil {
			return nil, err
		}
		if len(addrs) == 0 {
			return nil, errutil.BadRequest("Could not resolve hostname to any IP address")
		}
	}
	if !allowInternal && slices.ContainsFunc(addrs, isPrivateIP) {
		return nil, errutil.BadRequest(PrivateAddressRefusedMessage)
	}

	ips := make([]string, len(addrs))
	for i, addr := range addrs {
		ips[i] = addr.String()
	}
	return ips, nil
}

// DialContext is a dialer for clients that open their own connections and accept a dial function
// (database drivers, OIDC libraries). It resolves the host, applies the checks, and connects only
// to the addresses it checked.
func (g *Guard) DialContext(ctx context.Context, network, address string) (net.Conn, error) {
	host, port, err := net.SplitHostPort(address)
	if err != nil {
		return nil, fmt.Errorf("splitting dial address: %w", err)
	}

	var addrs []netip.Addr
	if addr, isIP := parseIP(host); isIP {
		addrs = []netip.Addr{addr}
	} else if addrs, err = g.lookup(ctx, host); err != nil {
		return nil, err
	}

	if !g.settings.IsDevelopmentMode {
		if !g.settings.AllowInternalIPConnections && slices.ContainsFunc(addrs, isPrivateIP) {
			g.logger.WarnContext(ctx, "safehttp: dial rejecting private/internal IP", slog.String("hostname", host))
			return nil, errutil.BadRequest(PrivateAddressRefusedMessage)
		}
		if _, err := g.CheckHost(ctx, HostCheck{Host: host, PreResolved: addrs}); err != nil {
			return nil, err
		}
	}
	return dialFirstReachable(ctx, network, ipv4First(addrs), port)
}

// DialCheckedAddresses returns a dialer that ignores the host it is asked for and connects to the
// addresses a CheckHost call returned, in that order.
func DialCheckedAddresses(checked []string) func(ctx context.Context, network, address string) (net.Conn, error) {
	return func(ctx context.Context, network, address string) (net.Conn, error) {
		_, port, err := net.SplitHostPort(address)
		if err != nil {
			return nil, fmt.Errorf("splitting dial address: %w", err)
		}
		var addrs []netip.Addr
		for _, ip := range checked {
			if addr, isIP := parseIP(ip); isIP {
				addrs = append(addrs, addr)
			}
		}
		return dialFirstReachable(ctx, network, addrs, port)
	}
}
