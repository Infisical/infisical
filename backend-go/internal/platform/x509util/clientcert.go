package x509util

import (
	"net/http"
	"regexp"
	"strings"
)

var rfc9440ByteSequence = regexp.MustCompile(`^:([A-Za-z0-9+/]+={0,2}):$`)

func rfc9440ItemToPEM(item string) (string, bool) {
	m := rfc9440ByteSequence.FindStringSubmatch(strings.TrimSpace(item))
	if m == nil {
		return "", false
	}
	b64 := m[1]
	var lines []string
	for len(b64) > 64 {
		lines = append(lines, b64[:64])
		b64 = b64[64:]
	}
	lines = append(lines, b64)
	return pemBeginCertificate + "\n" + strings.Join(lines, "\n") + "\n" + pemEndCertificate, true
}

// ReadClientCertificateHeader returns the client certificate a TLS-terminating proxy forwarded.
// Cloudflare sends RFC 9440 (leaf in one header, intermediates in another); nginx and AWS ALB send a
// URL-encoded PEM chain, returned as is. A malformed RFC 9440 value is returned unchanged so it fails
// like any unreadable certificate.
func ReadClientCertificateHeader(h http.Header, leafHeader, chainHeader string) (string, bool) {
	if leafHeader == "" {
		return "", false
	}
	values, ok := h[http.CanonicalHeaderKey(leafHeader)]
	if !ok || len(values) != 1 {
		return "", false
	}
	leaf := values[0]
	if !strings.HasPrefix(leaf, ":") {
		return leaf, true
	}
	items := []string{leaf}
	if chainHeader != "" {
		if chain := h.Values(chainHeader); len(chain) == 1 && strings.TrimSpace(chain[0]) != "" {
			items = append(items, strings.Split(chain[0], ",")...)
		}
	}
	pems := make([]string, 0, len(items))
	for _, item := range items {
		p, ok := rfc9440ItemToPEM(item)
		if !ok {
			return leaf, true
		}
		pems = append(pems, p)
	}
	return strings.Join(pems, "\n"), true
}
