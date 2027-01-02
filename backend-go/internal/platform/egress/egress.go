// Package egress is the only way the backend connects to an address a user configured (a webhook
// URL, an app connection host, a database for dynamic secrets, an LDAP or OIDC server).
//
// The address check runs in the dialer's Control hook, on the IP the socket is about to connect
// to. That is after DNS resolution and on every connection, so a name that resolves differently
// the second time (DNS rebinding), a redirect to an internal host, an IP written in an unusual
// form, or a client library that resolves the host itself cannot get past it: there is no
// "validate, then connect" gap to race. Callers do not validate URLs; they dial through a Policy.
package egress

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"syscall"
	"time"
)

// ErrBlocked is returned (wrapped) when a connection to an internal address is refused.
var ErrBlocked = errors.New("connections to local or private addresses are not allowed")

// ErrResponseTooLarge is returned when a response body exceeds the client's cap.
var ErrResponseTooLarge = errors.New("response exceeds the maximum allowed size")

// DefaultMaxResponseBytes caps a response body read through HTTPClient.
const DefaultMaxResponseBytes int64 = 10 << 20

var internalPrefixes = mustPrefixes(
	// IPv4
	"0.0.0.0/8", "255.255.255.255/32", "224.0.0.0/4", "169.254.0.0/16", "127.0.0.0/8", "100.64.0.0/10",
	"10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16",
	"192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24", "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "240.0.0.0/4",
	// IPv6
	"::/128", "::1/128", "ff00::/8", "fe80::/10", "fc00::/7",
	"2001:db8::/32", "2001:2::/48", "100::/64", "2002::/16", "64:ff9b::/96", "64:ff9b:1::/48",
)

func mustPrefixes(cidrs ...string) []netip.Prefix {
	out := make([]netip.Prefix, len(cidrs))
	for i, c := range cidrs {
		out[i] = netip.MustParsePrefix(c)
	}
	return out
}

// IsInternal reports whether addr is loopback, private, link-local (cloud metadata included),
// carrier-grade NAT, multicast, unspecified or reserved. An IPv4-mapped IPv6 address is judged as
// the IPv4 address it carries.
func IsInternal(addr netip.Addr) bool {
	if !addr.IsValid() {
		return true
	}
	addr = addr.Unmap().WithZone("")
	for _, p := range internalPrefixes {
		if p.Contains(addr) {
			return true
		}
	}
	return false
}

// Policy decides which addresses may be connected to. The zero value blocks internal addresses.
type Policy struct {
	// AllowInternal permits internal addresses. Set it from the instance settings that exist for
	// self-hosted deployments (ALLOW_INTERNAL_IP_CONNECTIONS and the per-feature *_ALLOW_INTERNAL_IP
	// flags) and in development mode, never from request input.
	AllowInternal bool
	// AllowPrivate permits only the private part of internal space (RFC 1918, carrier-grade NAT,
	// IPv6 unique-local). It is for a gateway's listen address, which sits on a private network;
	// loopback, link-local (cloud metadata) and the other internal ranges stay refused.
	AllowPrivate bool
	// Reserved, when set, refuses Infisical's own database, Redis and ClickHouse hosts even where
	// AllowInternal would let the connection through.
	Reserved *ReservedHosts
}

func (p Policy) control(ctx context.Context, _, address string, _ syscall.RawConn) error {
	if p.AllowInternal && p.Reserved == nil {
		return nil
	}
	addrPort, err := netip.ParseAddrPort(address)
	if err != nil {
		return fmt.Errorf("egress: unreadable address %q: %w", address, ErrBlocked)
	}
	addr := addrPort.Addr()
	if !p.AllowInternal && IsInternal(addr) && !(p.AllowPrivate && isPrivate(addr)) {
		return fmt.Errorf("egress: %s: %w", addr, ErrBlocked)
	}
	if p.Reserved != nil {
		return p.Reserved.check(ctx, addr)
	}
	return nil
}

// Dialer returns a dialer that refuses internal addresses at connect time. Hand its DialContext to
// any client that accepts one (pgx, go-ldap, ssh, redis, gRPC).
func (p Policy) Dialer() *net.Dialer {
	return &net.Dialer{Timeout: 10 * time.Second, KeepAlive: 30 * time.Second, ControlContext: p.control}
}

// DialContext dials through Dialer.
func (p Policy) DialContext(ctx context.Context, network, address string) (net.Conn, error) {
	return p.Dialer().DialContext(ctx, network, address)
}

// HTTPClient returns a client for user-configured URLs. Every connection it opens, redirects
// included, goes through the policy's dialer. It ignores proxy environment variables (a proxy
// would make the dial target the proxy, not the destination), refuses URLs that carry
// credentials, follows at most five redirects and caps the response body.
func (p Policy) HTTPClient(timeout time.Duration) *http.Client {
	transport := &http.Transport{
		Proxy:                 nil,
		DialContext:           p.Dialer().DialContext,
		ForceAttemptHTTP2:     true,
		TLSHandshakeTimeout:   10 * time.Second,
		ResponseHeaderTimeout: timeout,
		MaxIdleConns:          100,
		IdleConnTimeout:       90 * time.Second,
	}
	return &http.Client{
		Transport: &guard{next: transport, maxBytes: DefaultMaxResponseBytes},
		Timeout:   timeout,
		CheckRedirect: func(_ *http.Request, via []*http.Request) error {
			if len(via) >= 5 {
				return errors.New("egress: stopped after 5 redirects")
			}
			return nil
		},
	}
}

type maxResponseBytesKey struct{}

// WithMaxResponseBytes sets the response body cap for requests made with ctx, for the few callers
// whose responses are legitimately larger or must be smaller than DefaultMaxResponseBytes.
func WithMaxResponseBytes(ctx context.Context, limit int64) context.Context {
	return context.WithValue(ctx, maxResponseBytesKey{}, limit)
}

type guard struct {
	next     http.RoundTripper
	maxBytes int64
}

func (g *guard) RoundTrip(req *http.Request) (*http.Response, error) {
	if req.URL.User != nil {
		return nil, errors.New("egress: URLs with user credentials (e.g., user:pass@) are not allowed")
	}
	res, err := g.next.RoundTrip(req)
	if err != nil {
		return nil, err
	}
	maxBytes := g.maxBytes
	if limit, ok := req.Context().Value(maxResponseBytesKey{}).(int64); ok && limit > 0 {
		maxBytes = limit
	}
	res.Body = &cappedBody{ReadCloser: res.Body, left: maxBytes}
	return res, nil
}

type cappedBody struct {
	io.ReadCloser
	left int64
}

func (b *cappedBody) Read(p []byte) (int, error) {
	if b.left <= 0 {
		// Only an error if the body really has more.
		var probe [1]byte
		n, err := b.ReadCloser.Read(probe[:])
		if n > 0 {
			return 0, ErrResponseTooLarge
		}
		return 0, err
	}
	if int64(len(p)) > b.left {
		p = p[:b.left]
	}
	n, err := b.ReadCloser.Read(p)
	b.left -= int64(n)
	return n, err
}
