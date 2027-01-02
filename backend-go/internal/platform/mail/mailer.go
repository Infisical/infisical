package mail

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/mail"
	"net/smtp"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// Message is one email to render and send.
type Message struct {
	Template    Template
	SubjectLine string
	Recipients  []string
	// Substitutions holds the template's variables: a map, or a struct with json tags.
	Substitutions any
	Attachments   []Attachment
}

// Attachment is a file sent with a message. ContentType defaults to application/octet-stream.
type Attachment struct {
	Filename    string
	Content     []byte
	ContentType string
}

// Result reports the recipients the SMTP server refused while accepting at least one other.
type Result struct {
	Rejected []string
}

// Mailer is what the rest of the backend sends email through.
type Mailer interface {
	SendMail(ctx context.Context, message Message) (Result, error)
	// Verify reports whether the SMTP server accepts a connection with the configured settings.
	Verify(ctx context.Context) bool
}

// AccessTokenSource supplies the OAuth access token for XOAUTH2. renew asks for a new token because
// the server refused the previous one.
type AccessTokenSource interface {
	AccessToken(ctx context.Context, renew bool) (string, error)
}

// Config is the SMTP configuration, one field per SMTP_* setting of the TS backend.
type Config struct {
	// Host is SMTP_HOST. When empty, emails are rendered and logged instead of sent.
	Host string
	Port int
	// HeloHost is the name given in EHLO (SMTP_HELO_HOST).
	HeloHost    string
	Username    string
	Password    string
	FromName    string
	FromAddress string
	// IgnoreTLS skips STARTTLS even when the server offers it. Port 465 always uses TLS.
	IgnoreTLS bool
	// RequireTLS fails the send when the server does not offer STARTTLS. IgnoreTLS wins over it.
	RequireTLS            bool
	TLSRejectUnauthorized bool
	// CustomCACert is SMTP_CUSTOM_CA_CERT decoded to PEM. When set it is the only trusted root.
	CustomCACert string
	// OAuth, when set together with Username, authenticates with XOAUTH2 instead of the password.
	OAuth AccessTokenSource

	// IsCloud and SiteURL are passed to every template.
	IsCloud bool
	SiteURL string
}

// implicitTLSPort is the port on which TLS starts with the connection instead of with STARTTLS.
// A variable so tests can serve implicit TLS on an unprivileged port.
var implicitTLSPort = 465

const (
	connectTimeout = 2 * time.Minute
	sessionTimeout = 10 * time.Minute
)

// ErrAllRecipientsRejected is returned when the SMTP server refused every recipient.
var ErrAllRecipientsRejected = errors.New("Can't send mail - all recipients were rejected") //nolint:staticcheck // message of nodemailer

// SMTPMailer sends email through one SMTP server, opening a connection per message.
type SMTPMailer struct {
	cfg    Config
	logger *slog.Logger
	roots  *x509.CertPool
}

func NewSMTPMailer(logger *slog.Logger, cfg *Config) (*SMTPMailer, error) {
	mailer := &SMTPMailer{cfg: *cfg, logger: logger}
	if cfg.CustomCACert != "" {
		mailer.roots = x509.NewCertPool()
		if !mailer.roots.AppendCertsFromPEM([]byte(cfg.CustomCACert)) {
			return nil, errors.New("mail: SMTP_CUSTOM_CA_CERT does not contain a PEM certificate")
		}
	}
	return mailer, nil
}

func (m *SMTPMailer) from() *mail.Address {
	return &mail.Address{Name: m.cfg.FromName, Address: m.cfg.FromAddress}
}

//nolint:gocritic // Message is passed by value so callers write a struct literal, as every other unit does
func (m *SMTPMailer) SendMail(ctx context.Context, message Message) (Result, error) {
	page, err := Render(message.Template, message.Substitutions, m.cfg.IsCloud, m.cfg.SiteURL)
	if err != nil {
		return Result{}, err
	}
	to := strings.Join(message.Recipients, ", ")

	if m.cfg.Host == "" {
		m.logger.InfoContext(ctx, "SMTP is not configured. Outputting it in terminal")
		m.logger.InfoContext(ctx, "email",
			slog.String("from", fmt.Sprintf("%q <%s>", m.cfg.FromName, m.cfg.FromAddress)), slog.String("to", to),
			slog.String("subject", message.SubjectLine), slog.String("html", page))
		return Result{Rejected: []string{}}, nil
	}

	raw, err := buildMIME(m.from(), to, message.SubjectLine, page, message.Attachments, time.Now())
	if err != nil {
		return Result{}, err
	}
	var rejected []string
	err = m.withSession(ctx, func(client *smtp.Client) error {
		rejected, err = deliver(client, m.cfg.FromAddress, envelopeAddresses(message.Recipients), raw)
		return err
	})
	if err != nil {
		return Result{}, err
	}
	return Result{Rejected: rejected}, nil
}

func (m *SMTPMailer) Verify(ctx context.Context) bool {
	if err := m.withSession(ctx, func(*smtp.Client) error { return nil }); err != nil {
		m.logger.ErrorContext(ctx, "SMTP error", slog.Any("error", err))
		return false
	}
	m.logger.InfoContext(ctx, "SMTP connected")
	return true
}

// withSession runs work on an authenticated connection. When the server refuses an OAuth access
// token the session is retried once with a renewed one.
func (m *SMTPMailer) withSession(ctx context.Context, work func(*smtp.Client) error) error {
	err := m.session(ctx, false, work)
	var refused *authRefusedError
	if m.cfg.OAuth != nil && errors.As(err, &refused) {
		return m.session(ctx, true, work)
	}
	return err
}

var ipv4Hostname = regexp.MustCompile(`^\d+\.\d+\.\d+\.\d+$`)

// heloName is SMTP_HELO_HOST, or what nodemailer announces without it: the machine's hostname
// when it is fully qualified, an address literal otherwise.
func (m *SMTPMailer) heloName() string {
	if m.cfg.HeloHost != "" {
		return m.cfg.HeloHost
	}
	hostname, err := os.Hostname()
	if err != nil {
		hostname = ""
	}
	return defaultHeloName(hostname)
}

func defaultHeloName(hostname string) string {
	switch {
	case !strings.Contains(hostname, "."):
		return "[127.0.0.1]"
	case ipv4Hostname.MatchString(hostname):
		return "[" + hostname + "]"
	default:
		return hostname
	}
}

type authRefusedError struct{ err error }

func (e *authRefusedError) Error() string { return e.err.Error() }
func (e *authRefusedError) Unwrap() error { return e.err }

func (m *SMTPMailer) session(ctx context.Context, renewToken bool, work func(*smtp.Client) error) error {
	host := m.cfg.Host
	if host == "" {
		host = "localhost"
	}
	tlsConfig := &tls.Config{
		ServerName:         host,
		RootCAs:            m.roots,
		InsecureSkipVerify: !m.cfg.TLSRejectUnauthorized, //nolint:gosec // SMTP_TLS_REJECT_UNAUTHORIZED=false is an operator's choice
		MinVersion:         tls.VersionTLS12,
	}

	address := net.JoinHostPort(host, strconv.Itoa(m.cfg.Port))
	dialer := &net.Dialer{Timeout: connectTimeout}
	var conn net.Conn
	var err error
	implicitTLS := m.cfg.Port == implicitTLSPort
	if implicitTLS {
		conn, err = (&tls.Dialer{NetDialer: dialer, Config: tlsConfig}).DialContext(ctx, "tcp", address)
	} else {
		conn, err = dialer.DialContext(ctx, "tcp", address)
	}
	if err != nil {
		return fmt.Errorf("mail: connect to %s: %w", address, err)
	}
	if err := conn.SetDeadline(time.Now().Add(sessionTimeout)); err != nil {
		return errors.Join(fmt.Errorf("mail: SMTP deadline: %w", err), conn.Close())
	}
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() }) //nolint:errcheck // closing only to unblock the session
	defer stop()

	client, err := smtp.NewClient(conn, host)
	if err != nil {
		return errors.Join(fmt.Errorf("mail: SMTP greeting: %w", err), conn.Close())
	}
	defer client.Close() //nolint:errcheck // the session result is already decided

	if err := client.Hello(m.heloName()); err != nil {
		return fmt.Errorf("mail: EHLO: %w", err)
	}
	if !implicitTLS && !m.cfg.IgnoreTLS {
		offered, _ := client.Extension("STARTTLS")
		switch {
		case offered:
			if err := client.StartTLS(tlsConfig); err != nil {
				return fmt.Errorf("mail: STARTTLS: %w", err)
			}
		case m.cfg.RequireTLS:
			return errors.New("mail: the SMTP server does not offer STARTTLS and SMTP_REQUIRE_TLS is set")
		}
	}

	auth, err := m.auth(ctx, client, renewToken)
	if err != nil {
		return err
	}
	if auth != nil {
		if err := client.Auth(auth); err != nil {
			return &authRefusedError{fmt.Errorf("mail: SMTP authentication: %w", err)}
		}
	}

	if err := work(client); err != nil {
		return err
	}
	return client.Quit()
}

// auth picks how to authenticate, in nodemailer's order: XOAUTH2 when OAuth is configured, else the
// first of PLAIN, LOGIN and CRAM-MD5 the server offers. A username without a password or OAuth
// means no authentication.
func (m *SMTPMailer) auth(ctx context.Context, client *smtp.Client, renewToken bool) (smtp.Auth, error) {
	if m.cfg.Username == "" {
		return nil, nil
	}
	if m.cfg.OAuth != nil {
		token, err := m.cfg.OAuth.AccessToken(ctx, renewToken)
		if err != nil {
			return nil, err
		}
		return &xoauth2Auth{username: m.cfg.Username, token: token}, nil
	}
	if m.cfg.Password == "" {
		return nil, nil
	}
	_, offered := client.Extension("AUTH")
	mechanisms := strings.Fields(strings.ToUpper(offered))
	for _, mechanism := range []string{"PLAIN", "LOGIN", "CRAM-MD5"} {
		if !contains(mechanisms, mechanism) {
			continue
		}
		switch mechanism {
		case "LOGIN":
			return &loginAuth{username: m.cfg.Username, password: m.cfg.Password}, nil
		case "CRAM-MD5":
			return smtp.CRAMMD5Auth(m.cfg.Username, m.cfg.Password), nil
		}
		break
	}
	return &plainAuth{username: m.cfg.Username, password: m.cfg.Password}, nil
}

func contains(list []string, item string) bool {
	for _, candidate := range list {
		if candidate == item {
			return true
		}
	}
	return false
}

// deliver sends one message and returns the recipients the server refused.
func deliver(client *smtp.Client, from string, recipients []string, raw []byte) ([]string, error) {
	if err := client.Mail(from); err != nil {
		return nil, fmt.Errorf("mail: MAIL FROM: %w", err)
	}
	rejected := []string{}
	for _, recipient := range recipients {
		if err := client.Rcpt(recipient); err != nil {
			rejected = append(rejected, recipient)
		}
	}
	if len(rejected) == len(recipients) {
		return nil, ErrAllRecipientsRejected
	}
	body, err := client.Data()
	if err != nil {
		return nil, fmt.Errorf("mail: DATA: %w", err)
	}
	if _, err := body.Write(raw); err != nil {
		return nil, fmt.Errorf("mail: write message: %w", err)
	}
	if err := body.Close(); err != nil {
		return nil, fmt.Errorf("mail: message refused: %w", err)
	}
	return rejected, nil
}

// envelopeAddresses extracts the bare addresses from recipients such as "Ada <ada@example.com>".
func envelopeAddresses(recipients []string) []string {
	addresses := []string{}
	for _, recipient := range recipients {
		parsed, err := mail.ParseAddressList(recipient)
		if err != nil {
			addresses = append(addresses, strings.TrimSpace(recipient))
			continue
		}
		for _, address := range parsed {
			addresses = append(addresses, address.Address)
		}
	}
	return addresses
}
