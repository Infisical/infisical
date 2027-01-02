// Package directory talks to an org's LDAP server: the bind that proves a config works and the
// group search behind group maps. Every connection dials through the egress policy, which checks
// the address the socket connects to, so there is no separate "validate the URL" step to race.
// Spec: backend/src/domains/platform/user-federation/ee/clients/ldap/client.ts.
package directory

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"log/slog"
	"strings"
	"time"

	"github.com/go-ldap/ldap/v3"

	"github.com/infisical/api/internal/domain/platform/userfederation/ldapconfig/service"
	"github.com/infisical/api/internal/platform/egress"
	"github.com/infisical/api/internal/platform/errutil"
)

const requestTimeout = 30 * time.Second

// URLCheck is the save-time check on a URL an admin enters.
type URLCheck interface {
	AssertURLAllowed(ctx context.Context, url string) error
}

type Client struct {
	logger  *slog.Logger
	policy  egress.Policy
	urls    URLCheck
	isCloud bool
}

func New(logger *slog.Logger, policy egress.Policy, urls URLCheck, isCloud bool) *Client {
	return &Client{logger: logger, policy: policy, urls: urls, isCloud: isCloud}
}

func (c *Client) AssertURLAllowed(ctx context.Context, url string) error {
	return c.urls.AssertURLAllowed(ctx, url)
}

// IsValidFilter is whether filter parses as an RFC 4515 search filter.
func IsValidFilter(filter string) bool {
	_, err := ldap.CompileFilter(filter)
	return err == nil
}

// TestConnection is whether the service account binds. A server that cannot be reached is false;
// only a refusal meant for the admin (a bad certificate, an internal address) is an error.
func (c *Client) TestConnection(ctx context.Context, server *service.Server) (bool, error) {
	conn, err := c.connect(ctx, server)
	if err != nil {
		if service.IsRefusal(err) {
			return false, err
		}
		c.logger.ErrorContext(ctx, "LDAP client error", slog.Any("error", err))
		return false, nil
	}
	defer conn.Close()
	if err := conn.Bind(server.BindDN, server.BindPass); err != nil {
		c.logger.ErrorContext(ctx, "Error binding to LDAP", slog.Any("error", err))
		return false, nil
	}
	return true, nil
}

// SearchGroups lists the entries under base that match filter, with the CN of each entry's DN.
// An entry whose DN has no CN is left out.
func (c *Client) SearchGroups(ctx context.Context, server *service.Server, base, filter string) ([]service.DirectoryGroup, error) {
	conn, err := c.connect(ctx, server)
	if err != nil {
		return nil, err
	}
	defer conn.Close()
	if err := conn.Bind(server.BindDN, server.BindPass); err != nil {
		return nil, err
	}
	result, err := conn.Search(ldap.NewSearchRequest(
		base, ldap.ScopeWholeSubtree, ldap.NeverDerefAliases, 0, 0, false, filter, []string{"dn"}, nil,
	))
	if err != nil {
		return nil, err
	}
	groups := make([]service.DirectoryGroup, 0, len(result.Entries))
	for _, entry := range result.Entries {
		if cn, ok := cnOf(entry.DN); ok {
			groups = append(groups, service.DirectoryGroup{DN: entry.DN, CN: cn})
		}
	}
	return groups, nil
}

// cnOf is the value of the first CN attribute in dn. Attribute types are case-insensitive.
func cnOf(dn string) (string, bool) {
	parsed, err := ldap.ParseDN(dn)
	if err != nil {
		return "", false
	}
	for _, rdn := range parsed.RDNs {
		for _, attribute := range rdn.Attributes {
			if strings.EqualFold(attribute.Type, "cn") {
				return attribute.Value, true
			}
		}
	}
	return "", false
}

func (c *Client) connect(ctx context.Context, server *service.Server) (*ldap.Conn, error) {
	tlsConfig, err := tlsConfigFor(server)
	if err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	conn, err := ldap.DialURL(server.URL, ldap.DialWithDialer(c.policy.Dialer()), ldap.DialWithTLSConfig(tlsConfig))
	if err != nil {
		if errors.Is(err, egress.ErrBlocked) {
			return nil, c.internalAddressRefused()
		}
		return nil, err
	}
	conn.SetTimeout(requestTimeout)
	return conn, nil
}

func (c *Client) internalAddressRefused() error {
	message := "The LDAP server URL resolves to a private or local IP address, which is not allowed."
	if !c.isCloud {
		message += " If you are self-hosting and the LDAP server is on your internal network, set the ALLOW_INTERNAL_IP_CONNECTIONS environment variable to true."
	}
	return errutil.BadRequest("%s", message)
}

// tlsConfigFor builds the TLS settings from the PEM fields an admin pasted. The server name comes
// from the URL, which go-ldap sets when the config has none.
func tlsConfigFor(server *service.Server) (*tls.Config, error) {
	config := &tls.Config{MinVersion: tls.VersionTLS12}
	if server.CaCert != "" {
		if !isCertificate(server.CaCert) {
			return nil, errutil.BadRequest("Invalid CA Certificate. Expected a PEM-encoded X.509 certificate.")
		}
		config.RootCAs = x509.NewCertPool()
		config.RootCAs.AppendCertsFromPEM([]byte(server.CaCert))
	}
	if server.ClientCertificate != "" && !isCertificate(server.ClientCertificate) {
		return nil, errutil.BadRequest("Invalid Client Certificate. Expected a PEM-encoded X.509 certificate.")
	}
	if server.ClientKeyCertificate != "" && !isPrivateKey(server.ClientKeyCertificate) {
		return nil, errutil.BadRequest("Invalid Client Private Key. Expected a PEM-encoded private key.")
	}
	if server.ClientCertificate != "" && server.ClientKeyCertificate != "" {
		pair, err := tls.X509KeyPair([]byte(server.ClientCertificate), []byte(server.ClientKeyCertificate))
		if err != nil {
			return nil, errutil.BadRequest("Invalid Client Private Key. Expected a PEM-encoded private key.")
		}
		config.Certificates = []tls.Certificate{pair}
	}
	return config, nil
}

func isCertificate(pemText string) bool {
	block, _ := pem.Decode([]byte(pemText))
	if block == nil {
		return false
	}
	_, err := x509.ParseCertificate(block.Bytes)
	return err == nil
}

func isPrivateKey(pemText string) bool {
	block, _ := pem.Decode([]byte(pemText))
	if block == nil {
		return false
	}
	if _, err := x509.ParsePKCS8PrivateKey(block.Bytes); err == nil {
		return true
	}
	if _, err := x509.ParsePKCS1PrivateKey(block.Bytes); err == nil {
		return true
	}
	_, err := x509.ParseECPrivateKey(block.Bytes)
	return err == nil
}
