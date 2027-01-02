// Package logurl redacts the URLs an SSO config carries before they reach the audit log.
package logurl

import (
	"net/url"
	"regexp"
	"strings"
)

var hasScheme = regexp.MustCompile(`(?i)^[a-z][a-z\d+\-.]*://`)

const redacted = "[REDACTED]"

// Sanitize keeps a URL's origin and the names of its query parameters: an identity provider's
// entry point can carry tokens in its path or query, and the audit log must not store them.
// Spec: backend/src/lib/logger/sanitize-url.ts.
func Sanitize(raw string) string {
	absolute := hasScheme.MatchString(raw)
	target := raw
	if !absolute {
		target = "http://relative.invalid/" + strings.TrimLeft(raw, "/")
	}
	parsed, err := url.Parse(target)
	if err != nil || parsed.Host == "" {
		return redacted
	}
	out := ""
	if absolute {
		out = strings.ToLower(parsed.Scheme) + "://" + parsed.Host
	}
	if parsed.Path == "" || parsed.Path == "/" {
		out += "/"
	} else {
		out += "/" + redacted
	}
	// The raw query is split by hand to keep the parameters in the order they were sent.
	var keys []string
	for _, pair := range strings.Split(parsed.RawQuery, "&") {
		if pair == "" {
			continue
		}
		key, _, _ := strings.Cut(pair, "=")
		if name, err := url.QueryUnescape(key); err == nil {
			key = name
		}
		keys = append(keys, key+"="+redacted)
	}
	if len(keys) > 0 {
		out += "?" + strings.Join(keys, "&")
	}
	return out
}
