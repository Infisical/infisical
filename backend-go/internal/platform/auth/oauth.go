package auth

import (
	"crypto/sha256"
	"encoding/base64"
	"net"
	"net/url"
	"strings"

	"golang.org/x/net/idna"
)

const (
	MCPEndpointPath         = "/api/mcp"
	MCPResourceMetadataPath = "/.well-known/oauth-protected-resource"
	// MCPServerURLMetadataPath is where the metadata for MCP_SERVER_URL is served, under MCPResourceMetadataPath.
	MCPServerURLMetadataPath = "/mcp"
)

// OAuthDelegationFull marks a token as carrying the user's authorization
// unnarrowed. A positive marker on purpose: absence has to keep meaning zero
// permissions, so a dropped claim fails closed.
const OAuthDelegationFull = "full"

// OAuthGrantType is an RFC 7591 grant type.
type OAuthGrantType string

const (
	OAuthGrantAuthorizationCode OAuthGrantType = "authorization_code"
	OAuthGrantRefreshToken      OAuthGrantType = "refresh_token"
	OAuthGrantTokenExchange     OAuthGrantType = "urn:ietf:params:oauth:grant-type:token-exchange"
)

// OAuthTokenType is an RFC 8693 section 3 token type identifier.
type OAuthTokenType string

const (
	OAuthTokenTypeJWT         OAuthTokenType = "urn:ietf:params:oauth:token-type:jwt"
	OAuthTokenTypeIDToken     OAuthTokenType = "urn:ietf:params:oauth:token-type:id_token"
	OAuthTokenTypeAccessToken OAuthTokenType = "urn:ietf:params:oauth:token-type:access_token"
)

// OAuthProductResourceAgentVaultMCP is a resource (RFC 8707) a product serves
// through Infisical's OAuth server, as opposed to Infisical's own MCP server.
const OAuthProductResourceAgentVaultMCP = "agent-vault-mcp"

// OAuthScope is a scope shown on the consent screen and mapped to rules by the permission owners.
type OAuthScope string

const (
	OAuthScopeSecretsDescribe         OAuthScope = "secrets:describe"
	OAuthScopeSecretsRead             OAuthScope = "secrets:read"
	OAuthScopeSecretsWrite            OAuthScope = "secrets:write"
	OAuthScopeCertificateManagerRead  OAuthScope = "certificate-manager:read"
	OAuthScopeCertificateManagerWrite OAuthScope = "certificate-manager:write"
)

// PKCEChallenge is the S256 challenge of a PKCE code verifier (RFC 7636 section 4.2).
func PKCEChallenge(codeVerifier string) string {
	sum := sha256.Sum256([]byte(codeVerifier))
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

// CanonicalOAuthResourceURL gives one spelling per resource (RFC 8707) URL,
// so two spellings of one host never count as two resources: lowercased
// punycode host, no default port, no trailing dot on the host or slashes on
// the path. ok is false for anything that is not an https URL (http only on a
// loopback address) without credentials, query or fragment.
func CanonicalOAuthResourceURL(raw string) (canonical string, ok bool) {
	if strings.ContainsAny(raw, "?#") {
		return "", false
	}
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.User != nil || u.Opaque != "" {
		return "", false
	}
	scheme := strings.ToLower(u.Scheme)
	hostname := strings.TrimRight(strings.ToLower(u.Hostname()), ".")
	if hostname == "" {
		return "", false
	}
	isLoopbackHTTP := scheme == "http" && (hostname == "localhost" || hostname == "127.0.0.1" || hostname == "::1")
	if scheme != "https" && !isLoopbackHTTP {
		return "", false
	}
	if net.ParseIP(hostname) == nil {
		if hostname, err = idna.Lookup.ToASCII(hostname); err != nil {
			return "", false
		}
	}

	host := hostname
	if strings.Contains(hostname, ":") {
		host = "[" + hostname + "]"
	}
	isDefaultPort := (scheme == "https" && u.Port() == "443") || (scheme == "http" && u.Port() == "80")
	if u.Port() != "" && !isDefaultPort {
		host = net.JoinHostPort(hostname, u.Port())
	}
	return scheme + "://" + host + strings.TrimRight(u.EscapedPath(), "/"), true
}
