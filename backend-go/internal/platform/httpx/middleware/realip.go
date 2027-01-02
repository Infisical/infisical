package middlewares

import (
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"strings"

	"github.com/infisical/api/internal/platform/httpx/reqctx"
)

// Checked in order; the first header present names the client. From request-ip, as in
// the TS plugin. (Its "Cf-Pseudo-IPv4" entry never matches Node's lowercased headers,
// so it is left out.)
var forwardedIPHeaders = []string{
	"cf-connecting-ip",
	"x-client-ip",
	"x-envoy-external-address",
	"x-forwarded-for",
	"fastly-client-ip",
	"true-client-ip",
	"x-real-ip",
	"x-cluser-client-ip",
	"forwarded-for",
	"x-forwarded",
	"forwarded",
	"x-appengine-user-ip",
}

// ParseTrustedProxies parses TRUSTED_PROXY_CIDRS: a comma-separated list of addresses and CIDR blocks.
func ParseTrustedProxies(value string) ([]netip.Prefix, error) {
	var trusted []netip.Prefix
	for _, entry := range strings.Split(value, ",") {
		entry = strings.TrimSpace(entry)
		if entry == "" {
			continue
		}
		if prefix, err := netip.ParsePrefix(entry); err == nil {
			trusted = append(trusted, prefix.Masked())
			continue
		}
		addr, err := netip.ParseAddr(entry)
		if err != nil {
			return nil, fmt.Errorf("TRUSTED_PROXY_CIDRS: invalid entry %q", entry)
		}
		trusted = append(trusted, netip.PrefixFrom(addr, addr.BitLen()))
	}
	return trusted, nil
}

func socketIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

func isTrustedProxy(ip string, trusted []netip.Prefix) bool {
	addr, err := netip.ParseAddr(ip)
	if err != nil {
		return false
	}
	addr = addr.Unmap()
	for _, prefix := range trusted {
		if prefix.Contains(addr) {
			return true
		}
	}
	return false
}

// clientIPBehindTrustedProxies walks X-Forwarded-For from the nearest hop outwards and
// returns the first address that is not a trusted proxy (proxy-addr semantics).
func clientIPBehindTrustedProxies(r *http.Request, trusted []netip.Prefix) string {
	hops := []string{socketIP(r)}
	forwarded := strings.Split(strings.Join(r.Header.Values("X-Forwarded-For"), ","), ",")
	for i := len(forwarded) - 1; i >= 0; i-- {
		if hop := strings.TrimSpace(forwarded[i]); hop != "" {
			hops = append(hops, hop)
		}
	}
	for _, hop := range hops[:len(hops)-1] {
		if !isTrustedProxy(hop, trusted) {
			return hop
		}
	}
	return hops[len(hops)-1]
}

func clientIPFromAnyHeader(r *http.Request) string {
	for _, header := range forwardedIPHeaders {
		value := strings.Join(r.Header.Values(header), ", ")
		if value == "" {
			continue
		}
		if first, _, found := strings.Cut(value, ","); found {
			return strings.TrimSpace(first)
		}
		return value
	}
	return socketIP(r)
}

// RealIP resolves the client IP and stores it, with the user agent, in the request
// context (reqctx.ClientFrom). With trusted proxies configured only they may name the
// client through X-Forwarded-For; without, any forwarding header is believed, which is
// the legacy default.
func RealIP(trustedProxies []netip.Prefix) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			var ip string
			if len(trustedProxies) > 0 {
				ip = clientIPBehindTrustedProxies(r, trustedProxies)
			} else {
				ip = clientIPFromAnyHeader(r)
			}
			ctx := reqctx.WithClient(r.Context(), reqctx.Client{IP: ip, UserAgent: r.UserAgent()})
			next.ServeHTTP(w, r.WithContext(ctx))
		})
	}
}

// RequestMemoizer gives each request its own reqctx memoizer.
func RequestMemoizer(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		next.ServeHTTP(w, r.WithContext(reqctx.WithMemoizer(r.Context())))
	})
}
