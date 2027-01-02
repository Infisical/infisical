package models

import (
	"fmt"
	"net"
	"net/url"
	"regexp"
	"strings"

	"github.com/infisical/api/internal/platform/errutil"
)

const (
	// EndpointPath is the one path an MCP gateway serves apps on.
	EndpointPath = "/mcp"
	// OauthPath is Agent Vault's authorization server entry on Infisical's own address.
	OauthPath = "/api/v1/agent-vault/mcp/oauth"
	// ManagedPathPrefix is where the managed MCP gateway of each project is served on Infisical's own address.
	ManagedPathPrefix = "/api/agent-vault/projects/"
	// PublicURLMaxLength bounds the public URL an admin saves.
	PublicURLMaxLength = 2048
)

var dnsNamePattern = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$`)

var loopbackHosts = map[string]bool{"localhost": true, "127.0.0.1": true, "::1": true}

// normalizedURL parses raw the way a WHATWG URL parser spells it: lower-case host, no default port.
func normalizedURL(raw string) (*url.URL, bool) {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Host == "" || u.Opaque != "" {
		return nil, false
	}
	u.Scheme = strings.ToLower(u.Scheme)
	hostname, port := strings.ToLower(u.Hostname()), u.Port()
	if (u.Scheme == "https" && port == "443") || (u.Scheme == "http" && port == "80") {
		port = ""
	}
	if strings.Contains(hostname, ":") {
		hostname = "[" + hostname + "]"
	}
	u.Host = hostname
	if port != "" {
		u.Host = hostname + ":" + port
	}
	return u, true
}

// CanonicalResourceURL is the one spelling of an OAuth resource (RFC 8707) URL, so two spellings of one host never
// count as two resources. "" for anything but an https URL (http only on loopback) without credentials, query or
// fragment.
func CanonicalResourceURL(raw string) string {
	u, ok := normalizedURL(raw)
	if !ok {
		return ""
	}
	hostname := strings.Trim(u.Hostname(), "[]")
	isLoopbackHTTP := u.Scheme == "http" && loopbackHosts[hostname]
	if u.Scheme != "https" && !isLoopbackHTTP {
		return ""
	}
	if u.User != nil || u.RawQuery != "" || u.Fragment != "" || strings.ContainsAny(raw, "?#") {
		return ""
	}
	host := u.Host
	if trimmed := strings.TrimRight(u.Hostname(), "."); trimmed != u.Hostname() {
		if trimmed == "" {
			return ""
		}
		host = strings.Replace(host, u.Hostname(), trimmed, 1)
	}
	if host == "" {
		return ""
	}
	return fmt.Sprintf("%s://%s%s", u.Scheme, host, strings.TrimRight(u.EscapedPath(), "/"))
}

func originOf(raw string) string {
	if raw == "" {
		return ""
	}
	u, ok := normalizedURL(raw)
	if !ok {
		return ""
	}
	return u.Scheme + "://" + u.Host
}

// isPlainHost refuses hosts a URL parser accepts but a shell would read as code: only a DNS name or an IP literal.
func isPlainHost(host string) bool {
	if strings.HasPrefix(host, "[") {
		ip := net.ParseIP(strings.Trim(host, "[]"))
		return ip != nil && ip.To4() == nil
	}
	return dnsNamePattern.MatchString(host)
}

// ParsePublicURL checks a public URL an admin saves and returns the canonical spelling that is stored and compared.
// A refusal never echoes the URL as typed, which may hold credentials.
func ParsePublicURL(raw string, instance Instance) (string, error) {
	canonical := CanonicalResourceURL(raw)
	if canonical == "" {
		return "", errutil.BadRequest("The MCP public URL must be an https address, such as https://mcp.example.com, with no user name, query or fragment. Plain http is allowed only for localhost.")
	}
	u, _ := normalizedURL(canonical)
	hostOnly := u.Host
	if port := u.Port(); port != "" {
		hostOnly = strings.TrimSuffix(hostOnly, ":"+port)
	}
	if !isPlainHost(hostOnly) {
		return "", errutil.BadRequest("Enter a public URL with a plain host name, such as https://mcp.acme.com.")
	}
	origin := u.Scheme + "://" + u.Host
	if canonical != origin {
		return "", errutil.BadRequest("The MCP public URL '%s' must be only the address, with no path, such as https://mcp.example.com. Apps connect to it at %s.", canonical, EndpointPath)
	}
	for _, own := range []string{originOf(instance.SiteURL), originOf(instance.MCPServerURL)} {
		if own != "" && own == origin {
			return "", errutil.BadRequest("The MCP public URL '%s' is Infisical's own address. Use the address your MCP gateway is reachable at.", canonical)
		}
	}
	return canonical, nil
}
