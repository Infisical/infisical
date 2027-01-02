package safehttp

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/infisical/api/internal/platform/errutil"
)

const (
	// How long one address gets before the next is tried, so a dead IPv6 path does not stall a host
	// that also has a healthy IPv4 one.
	perAddressDialTimeout    = 5 * time.Second
	reachabilityProbeTimeout = 10 * time.Second
)

// ipv4First orders addresses so a healthy IPv4 path is tried before IPv6.
func ipv4First(addrs []netip.Addr) []netip.Addr {
	sorted := slices.Clone(addrs)
	slices.SortStableFunc(sorted, func(a, b netip.Addr) int {
		switch {
		case a.Is4() == b.Is4():
			return 0
		case a.Is4():
			return -1
		default:
			return 1
		}
	})
	return sorted
}

// dialFirstReachable connects to the addresses in order and never to anything else.
func dialFirstReachable(ctx context.Context, network string, addrs []netip.Addr, port string) (net.Conn, error) {
	if len(addrs) == 0 {
		return nil, errors.New("no address to dial")
	}
	dialer := &net.Dialer{Timeout: perAddressDialTimeout, KeepAlive: 30 * time.Second}
	var errs []error
	for _, addr := range addrs {
		conn, err := dialer.DialContext(ctx, network, net.JoinHostPort(addr.String(), port))
		if err == nil {
			return conn, nil
		}
		errs = append(errs, err)
		if ctx.Err() != nil {
			break
		}
	}
	return nil, fmt.Errorf("dialing checked addresses: %w", errors.Join(errs...))
}

type pinKey struct{}

type pin struct {
	host *PinnedHost
	// family is 4 or 6 to use only that address family, 0 for either.
	family int
}

func withPin(ctx context.Context, host *PinnedHost, family int) context.Context {
	return context.WithValue(ctx, pinKey{}, pin{host: host, family: family})
}

// dialPinned is the transport's dialer. A request to the pinned host connects only to its checked
// addresses. Any other host is dialed normally: that is a forward proxy, reached at its own address.
func dialPinned(ctx context.Context, network, address string) (net.Conn, error) {
	pinned, _ := ctx.Value(pinKey{}).(pin) //nolint:errcheck // no pin in the context leaves the zero value, handled below
	host, port, err := net.SplitHostPort(address)
	if err != nil {
		return nil, fmt.Errorf("splitting dial address: %w", err)
	}
	if pinned.host == nil || strings.TrimSuffix(host, ".") != pinned.host.Hostname {
		return (&net.Dialer{Timeout: 30 * time.Second, KeepAlive: 30 * time.Second}).DialContext(ctx, network, address)
	}

	addrs := ipv4First(pinned.host.Addrs)
	if pinned.family != 0 {
		// A requested family that is unavailable is an error rather than a silent switch: some
		// endpoints only work on the one asked for.
		addrs = slices.DeleteFunc(addrs, func(addr netip.Addr) bool { return addr.Is4() != (pinned.family == 4) })
		if len(addrs) == 0 {
			return nil, &net.DNSError{Err: "no such host", Name: host, IsNotFound: true}
		}
	}
	return dialFirstReachable(ctx, network, addrs, port)
}

func preferred(addrs []netip.Addr) netip.Addr {
	return ipv4First(addrs)[0]
}

// PickAddress returns one checked address for clients that take the host name and the address to
// connect to separately (smbclient -I). With several addresses it prefers one that answers on the
// port; if none does, the client's own connection reports the error.
func PickAddress(ctx context.Context, host *PinnedHost, port int) netip.Addr {
	if len(host.Addrs) == 1 {
		return host.Addrs[0]
	}
	ctx, cancel := context.WithTimeout(ctx, reachabilityProbeTimeout)
	defer cancel()
	conn, err := dialFirstReachable(ctx, "tcp", ipv4First(host.Addrs), strconv.Itoa(port))
	if err != nil {
		return preferred(host.Addrs)
	}
	defer errutil.DeferErr(ctx, conn.Close, "closing reachability probe connection")
	if remote, ok := conn.RemoteAddr().(*net.TCPAddr); ok {
		return remote.AddrPort().Addr().Unmap()
	}
	return preferred(host.Addrs)
}

var defaultPorts = map[string]int{"ldap": 389, "ldaps": 636, "http": 80, "https": 443}

// PinnedURL is a URL whose host was replaced by a checked address.
type PinnedURL struct {
	URL string
	// VerifyHostname is the original name the TLS certificate must still be checked against.
	// Empty when the URL was left as is.
	VerifyHostname string
}

// PinURL is for clients that resolve the URL's host themselves and accept no dialer (LDAP
// libraries): it puts one checked address in the URL so a second DNS answer cannot redirect the
// connection. SNI is left alone on purpose, so connections that send none today keep sending none.
func PinURL(ctx context.Context, rawURL string, host *PinnedHost) (PinnedURL, error) {
	if host == nil || len(host.Addrs) == 0 {
		return PinnedURL{URL: rawURL}, nil
	}
	if _, isIP := parseIP(host.Hostname); isIP {
		return PinnedURL{URL: rawURL}, nil
	}
	parsed, err := url.Parse(rawURL)
	if err != nil {
		return PinnedURL{}, fmt.Errorf("parsing URL to pin: %w", err)
	}

	port, err := strconv.Atoi(parsed.Port())
	if err != nil {
		port = 0
	}
	if port == 0 {
		port = defaultPorts[parsed.Scheme]
	}
	addr := preferred(host.Addrs)
	if len(host.Addrs) > 1 && port != 0 {
		addr = PickAddress(ctx, host, port)
	}

	pinnedHost := addr.String()
	if addr.Is6() {
		pinnedHost = "[" + pinnedHost + "]"
	}
	if explicitPort := parsed.Port(); explicitPort != "" {
		pinnedHost += ":" + explicitPort
	}
	parsed.Host = pinnedHost
	return PinnedURL{URL: parsed.String(), VerifyHostname: host.Hostname}, nil
}
