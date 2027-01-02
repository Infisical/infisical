// Package models holds what a running proxy or MCP gateway is told about itself: its settings, and the certificate
// authority a proxy serves. Spec: backend/src/ee/services/agent-vault-proxy (bootstrap, heartbeat) and
// agent-vault-ca-fns.ts.
package models

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/sha256"
	"crypto/x509"
	"encoding/hex"
	"encoding/pem"
	"fmt"
	"strings"
	"time"

	proxymodels "github.com/infisical/api/internal/domain/agentvault/proxy/models"
	"github.com/infisical/api/internal/platform/errutil"
)

const (
	MaxRootCaPEMLength = 16384
	// notBeforeTolerance: a CA made moments before the proxy started can read as not yet valid when this server's
	// clock is behind.
	notBeforeTolerance = 5 * time.Minute
	mcpOauthPath       = "/api/v1/agent-vault/mcp/oauth"
)

// McpConfig tells an MCP gateway where it serves apps and where they sign in.
type McpConfig struct {
	PublicURL           string
	AuthorizationServer string
}

// Config is the settings a proxy or MCP gateway runs with.
type Config struct {
	// TrafficPolicy is the stored name: a released CLI lets every host through under a value it doesn't know.
	TrafficPolicy proxymodels.TrafficPolicy
	AllowedHosts  *string
	PollInterval  int
	Mcp           *McpConfig
}

// ConfigOf is the settings p runs with. An MCP gateway learns its sign-in server only when SITE_URL is set.
func ConfigOf(p *proxymodels.Proxy, siteURL string) Config {
	rec := p.Record()
	config := Config{TrafficPolicy: rec.TrafficPolicy.Stored(), AllowedHosts: rec.AllowedHosts, PollInterval: rec.PollInterval}
	if rec.Type == proxymodels.TypeMcpGateway && rec.PublicURL != nil && *rec.PublicURL != "" && siteURL != "" {
		config.Mcp = &McpConfig{PublicURL: *rec.PublicURL, AuthorizationServer: siteURL + mcpOauthPath}
	}
	return config
}

var tokenForCommandMessage = map[proxymodels.Type]string{
	proxymodels.TypeProxy:      "This token belongs to a proxy. Run `infisical agent-vault proxy` with it.",
	proxymodels.TypeMcpGateway: "This token belongs to an MCP gateway. Run `infisical agent-vault mcp-gateway` with it.",
}

// AssertStartedByItsCommand refuses a token passed to the wrong command, before anything is written. A released CLI
// sends no type, but only `proxy --ca-cert` sends a served CA, which an MCP gateway never has.
func AssertStartedByItsCommand(p *proxymodels.Proxy, requested *proxymodels.Type, servesCa bool) error {
	actual := p.Record().Type
	if (requested != nil && *requested != actual) || (actual == proxymodels.TypeMcpGateway && servesCa) {
		return errutil.Forbidden("%s", tokenForCommandMessage[actual]).WithName("AgentVaultProxyTypeMismatch")
	}
	return nil
}

// ErrTokenRejected is what a proxy gets once its token was rotated or revoked.
func ErrTokenRejected() error {
	return errutil.Unauthorized("This Agent Vault token has been revoked").WithName("ProxyTokenRejected")
}

// ServedRootCa is a CA a proxy reports serving itself.
type ServedRootCa struct {
	Fingerprint string
	ExpiresAt   time.Time
}

// ParseServedRootCa applies the rules the CLI applies before it serves a CA.
func ParseServedRootCa(certificatePEM string, now time.Time) (*ServedRootCa, error) {
	if len(certificatePEM) > MaxRootCaPEMLength {
		return nil, errutil.BadRequest("The certificate authority is too large to be a valid CA certificate")
	}
	block, _ := pem.Decode([]byte(certificatePEM))
	var cert *x509.Certificate
	if block != nil && block.Type == "CERTIFICATE" {
		cert, _ = x509.ParseCertificate(block.Bytes)
	}
	if cert == nil {
		return nil, errutil.BadRequest("The certificate authority is not a valid PEM certificate. Send the proxy's ca.crt exactly as written.")
	}
	if !cert.BasicConstraintsValid || !cert.IsCA {
		return nil, errutil.BadRequest("The certificate is not a certificate authority. A proxy serves a CA, not a leaf certificate.")
	}
	if key, ok := cert.PublicKey.(*ecdsa.PublicKey); !ok || key.Curve != elliptic.P256() {
		return nil, errutil.BadRequest("The proxy's certificate authority must use a P-256 ECDSA key.")
	}
	if !cert.NotAfter.After(now) || cert.NotBefore.After(now.Add(notBeforeTolerance)) {
		return nil, errutil.BadRequest("%s", fmt.Sprintf("The proxy's certificate authority isn't valid yet or has expired (valid from %s to %s).",
			isoString(cert.NotBefore), isoString(cert.NotAfter)))
	}
	return &ServedRootCa{Fingerprint: fingerprintOf(block.Bytes), ExpiresAt: cert.NotAfter}, nil
}

func isoString(t time.Time) string { return t.UTC().Format("2006-01-02T15:04:05.000Z") }

// fingerprintOf is "SHA256:AB:CD:..." over the DER bytes, the form the CLI reports.
func fingerprintOf(der []byte) string {
	sum := sha256.Sum256(der)
	hexed := strings.ToUpper(hex.EncodeToString(sum[:]))
	pairs := make([]string, 0, len(sum))
	for i := 0; i < len(hexed); i += 2 {
		pairs = append(pairs, hexed[i:i+2])
	}
	return "SHA256:" + strings.Join(pairs, ":")
}
