package bootstrap

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"errors"
	"fmt"
	"net"
	"net/smtp"
	"strconv"
	"time"
)

// SMTPSettings are the SMTP_* environment settings the connection check needs.
type SMTPSettings struct {
	Host                  string
	Port                  int
	Username              string
	Password              string
	IgnoreTLS             bool
	RequireTLS            bool
	TLSRejectUnauthorized bool
	// CustomCACert is SMTP_CUSTOM_CA_CERT: a base64-encoded PEM bundle.
	CustomCACert string
}

// VerifySMTP does what nodemailer's transport.verify() does: connect, say EHLO,
// upgrade to TLS and authenticate, without sending mail.
// TODO(port): smtp. Replace with the SMTP service's Verify once that unit lands.
func VerifySMTP(ctx context.Context, s *SMTPSettings) error {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()

	tlsConfig, err := s.tlsConfig()
	if err != nil {
		return err
	}
	addr := net.JoinHostPort(s.Host, strconv.Itoa(s.Port))
	conn, err := (&net.Dialer{}).DialContext(ctx, "tcp", addr)
	if err != nil {
		return fmt.Errorf("smtp: connecting to %s: %w", addr, err)
	}
	// client.Quit closes the connection on success; this covers the failure paths.
	defer conn.Close() //nolint:errcheck // already closed on success, and a failed verify reports its own error
	if deadline, ok := ctx.Deadline(); ok {
		if err := conn.SetDeadline(deadline); err != nil {
			return fmt.Errorf("smtp: setting the deadline: %w", err)
		}
	}

	implicitTLS := s.Port == 465
	if implicitTLS {
		conn = tls.Client(conn, tlsConfig)
	}
	client, err := smtp.NewClient(conn, s.Host)
	if err != nil {
		return fmt.Errorf("smtp: greeting: %w", err)
	}
	if err := client.Hello("localhost"); err != nil {
		return fmt.Errorf("smtp: EHLO: %w", err)
	}

	if !implicitTLS && !s.IgnoreTLS {
		offered, _ := client.Extension("STARTTLS")
		switch {
		case offered:
			if err := client.StartTLS(tlsConfig); err != nil {
				return fmt.Errorf("smtp: STARTTLS: %w", err)
			}
		case s.RequireTLS:
			return errors.New("smtp: server does not offer STARTTLS and SMTP_REQUIRE_TLS is set")
		}
	}

	if s.Username != "" && s.Password != "" {
		if err := client.Auth(plainAuth{username: s.Username, password: s.Password}); err != nil {
			return fmt.Errorf("smtp: authenticating: %w", err)
		}
	}
	return client.Quit()
}

func (s *SMTPSettings) tlsConfig() (*tls.Config, error) {
	cfg := &tls.Config{
		ServerName:         s.Host,
		MinVersion:         tls.VersionTLS12,
		InsecureSkipVerify: !s.TLSRejectUnauthorized, //nolint:gosec // SMTP_TLS_REJECT_UNAUTHORIZED=false is the operator's explicit choice
	}
	if s.CustomCACert == "" {
		return cfg, nil
	}
	pem, err := base64.StdEncoding.DecodeString(s.CustomCACert)
	if err != nil {
		return nil, fmt.Errorf("smtp: SMTP_CUSTOM_CA_CERT is not base64: %w", err)
	}
	pool, err := x509.SystemCertPool()
	if err != nil {
		pool = x509.NewCertPool()
	}
	if !pool.AppendCertsFromPEM(pem) {
		return nil, errors.New("smtp: SMTP_CUSTOM_CA_CERT holds no PEM certificate")
	}
	cfg.RootCAs = pool
	return cfg, nil
}

// plainAuth is AUTH PLAIN without net/smtp's refusal to authenticate over an
// unencrypted connection: SMTP_IGNORE_TLS deployments authenticate in clear, as nodemailer does.
type plainAuth struct{ username, password string }

func (a plainAuth) Start(*smtp.ServerInfo) (proto string, toServer []byte, err error) {
	return "PLAIN", []byte("\x00" + a.username + "\x00" + a.password), nil
}

func (a plainAuth) Next(_ []byte, more bool) ([]byte, error) {
	if more {
		return nil, errors.New("smtp: unexpected server challenge")
	}
	return nil, nil
}
