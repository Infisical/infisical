package clients

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/url"
	"strings"
	"time"

	"github.com/go-ldap/ldap/v3"

	"github.com/infisical/api/internal/domain/platform/identityauth/service"
	"github.com/infisical/api/internal/platform/egress"
	"github.com/infisical/api/internal/platform/errutil"
)

const ldapTimeout = 15 * time.Second

// LDAPDirectory binds to the LDAP servers identities configure. Every connection is dialed
// through the egress policy, so a server on an internal address is refused where the socket
// connects.
type LDAPDirectory struct {
	Egress egress.Policy
	Logger *slog.Logger
	// SelfHosted adds how to allow internal addresses to the refusal of one.
	SelfHosted bool
}

var _ service.LDAPDirectory = (*LDAPDirectory)(nil)

func (d *LDAPDirectory) TestConnection(ctx context.Context, server service.LDAPServer) (bool, error) {
	conn, err := d.connect(ctx, server)
	if err != nil {
		var refused *errutil.Error
		if errors.As(err, &refused) {
			return false, err
		}
		d.Logger.ErrorContext(ctx, "LDAP client error", slog.Any("error", err))
		return false, nil
	}
	defer conn.Close() //nolint:errcheck // nothing to do about a failed close
	if err := conn.Bind(server.BindDN, server.BindPass); err != nil {
		d.Logger.ErrorContext(ctx, "Error binding to LDAP", slog.Any("error", err))
		return false, nil
	}
	return true, nil
}

// Authenticate follows passport-ldapauth: bind as the search account, find the user with the
// filter, then bind as the user. The directory refusing either account, an unknown user and an
// address that may not be connected to are refusals; anything else is a failure.
func (d *LDAPDirectory) Authenticate(ctx context.Context, bind *service.LDAPBind) (map[string]any, error) {
	conn, err := d.connect(ctx, bind.Server)
	if err != nil {
		var refused *errutil.Error
		var dns *net.DNSError
		if errors.As(err, &refused) || errors.As(err, &dns) {
			return nil, fmt.Errorf("%w: %w", service.ErrLDAPBindRefused, err)
		}
		return nil, fmt.Errorf("connecting to the LDAP server: %w", err)
	}
	defer conn.Close() //nolint:errcheck // nothing to do about a failed close

	if err := conn.Bind(bind.Server.BindDN, bind.Server.BindPass); err != nil {
		return nil, ldapFailure("binding the search account", err)
	}
	filter := strings.ReplaceAll(bind.SearchFilter, "{{username}}", ldap.EscapeFilter(bind.Username))
	found, err := conn.Search(ldap.NewSearchRequest(
		bind.SearchBase, ldap.ScopeWholeSubtree, ldap.NeverDerefAliases, 0, int(ldapTimeout.Seconds()), false, filter, nil, nil,
	))
	if err != nil {
		return nil, ldapFailure("searching for the user", err)
	}
	if len(found.Entries) == 0 {
		return nil, fmt.Errorf("%w: no such user", service.ErrLDAPBindRefused)
	}
	entry := found.Entries[0]
	if err := conn.Bind(entry.DN, bind.Password); err != nil {
		return nil, ldapFailure("binding the user", err)
	}
	return ldapUser(entry), nil
}

// ldapUser is the entry as ldapjs reports it: a single-valued attribute is text, a multi-valued
// one a list.
func ldapUser(entry *ldap.Entry) map[string]any {
	user := map[string]any{"dn": entry.DN}
	for _, attribute := range entry.Attributes {
		switch len(attribute.Values) {
		case 0:
		case 1:
			user[attribute.Name] = attribute.Values[0]
		default:
			values := make([]any, len(attribute.Values))
			for i, value := range attribute.Values {
				values[i] = value
			}
			user[attribute.Name] = values
		}
	}
	return user
}

func ldapFailure(doing string, err error) error {
	if ldap.IsErrorAnyOf(err, ldap.LDAPResultInvalidCredentials, ldap.LDAPResultNoSuchObject, ldap.LDAPResultConstraintViolation) {
		return fmt.Errorf("%w: %s: %w", service.ErrLDAPBindRefused, doing, err)
	}
	return fmt.Errorf("%s: %w", doing, err)
}

// connect dials the server and starts the LDAP session, over TLS for an ldaps URL. An
// *errutil.Error is a setting the caller must fix.
func (d *LDAPDirectory) connect(ctx context.Context, server service.LDAPServer) (*ldap.Conn, error) {
	target, err := url.Parse(server.URL)
	if err != nil || target.Hostname() == "" || (target.Scheme != "ldap" && target.Scheme != "ldaps") {
		return nil, fmt.Errorf("unusable LDAP URL %q", server.URL)
	}
	var roots *x509.CertPool
	if server.CACert != "" {
		block, _ := pem.Decode([]byte(server.CACert))
		if block == nil {
			return nil, errutil.BadRequest("Invalid CA Certificate. Expected a PEM-encoded X.509 certificate.")
		}
		if _, err := x509.ParseCertificate(block.Bytes); err != nil {
			return nil, errutil.BadRequest("Invalid CA Certificate. Expected a PEM-encoded X.509 certificate.")
		}
		roots = x509.NewCertPool()
		roots.AppendCertsFromPEM([]byte(server.CACert))
	}
	port := target.Port()
	if port == "" {
		port = map[string]string{"ldap": "389", "ldaps": "636"}[target.Scheme]
	}

	ctx, cancel := context.WithTimeout(ctx, ldapTimeout)
	defer cancel()
	raw, err := d.Egress.DialContext(ctx, "tcp", net.JoinHostPort(target.Hostname(), port))
	if err != nil {
		if errors.Is(err, egress.ErrBlocked) {
			message := "The LDAP server URL resolves to a private or local IP address, which is not allowed."
			if d.SelfHosted {
				message += " If you are self-hosting and the LDAP server is on your internal network, set the ALLOW_INTERNAL_IP_CONNECTIONS environment variable to true."
			}
			return nil, errutil.BadRequest("%s", message).WithErr(err)
		}
		return nil, err
	}
	isTLS := target.Scheme == "ldaps"
	if isTLS {
		secured := tls.Client(raw, &tls.Config{ServerName: target.Hostname(), RootCAs: roots, MinVersion: tls.VersionTLS12})
		if err := secured.HandshakeContext(ctx); err != nil {
			_ = raw.Close() //nolint:errcheck // nothing to do about a failed close
			return nil, err
		}
		raw = secured
	}
	conn := ldap.NewConn(raw, isTLS)
	conn.SetTimeout(ldapTimeout)
	conn.Start()
	return conn, nil
}
