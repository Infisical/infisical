package providers

import (
	"bufio"
	"context"
	"crypto/tls"
	"encoding/base64"
	"errors"
	"fmt"
	"net"
	"net/url"
	"regexp"
	"strings"
	"time"
	"unicode/utf16"

	"github.com/go-ldap/ldap/v3"

	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/template"
)

const (
	ldapPasswordCharset = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_.~!*$#"
	ldapTimeout         = 10 * time.Second
	invalidLDIFMessage  = "Invalid LDIF format, refer to the documentation at Dynamic secrets > LDAP > LDIF Entries."
)

// LDAP issues directory users by applying LDIF templates. A static configuration rotates the password
// of the one entry its rotation LDIF names instead of creating users.
type LDAP struct {
	Dial DialFunc
}

type ldapInputs struct {
	url, binddn, bindpass string
	ca                    string
	sslRejectUnauthorized bool
	static                bool
	creationLdif          string
	revocationLdif        string
	rollbackLdif          string
	rotationLdif          string
}

func parseLDAPInputs(in Inputs) (*ldapInputs, error) {
	p := &ldapInputs{
		url: strings.TrimSpace(str(in, "url")), binddn: strings.TrimSpace(str(in, "binddn")), bindpass: strings.TrimSpace(str(in, "bindpass")),
		ca: str(in, "ca"), sslRejectUnauthorized: boolean(in, "sslRejectUnauthorized", true),
		static:       str(in, "credentialType") == "static",
		creationLdif: str(in, "creationLdif"), revocationLdif: str(in, "revocationLdif"),
		rollbackLdif: str(in, "rollbackLdif"), rotationLdif: str(in, "rotationLdif"),
	}
	required := map[string]string{"url": p.url, "binddn": p.binddn, "bindpass": p.bindpass}
	if p.static {
		required["rotationLdif"] = p.rotationLdif
	} else {
		if t, ok := in["credentialType"].(string); ok && t != "dynamic" {
			return nil, errutil.Invalid("Invalid input", "credentialType")
		}
		required["creationLdif"], required["revocationLdif"] = p.creationLdif, p.revocationLdif
	}
	for key, value := range required {
		if value == "" {
			return nil, errutil.Invalid("String must contain at least 1 character(s)", key)
		}
	}
	return p, nil
}

func (LDAP) ValidateInputs(_ context.Context, in Inputs, _ ValidateMeta) (Inputs, error) {
	p, err := parseLDAPInputs(in)
	if err != nil {
		return nil, err
	}
	withPassword := allow("Username", "Password", "EncodedPassword")
	checks := map[string]func(string) bool{}
	sources := map[string]string{}
	if p.static {
		checks["LDAP rotation"], sources["LDAP rotation"] = withPassword, p.rotationLdif
	} else {
		checks["LDAP creation"], sources["LDAP creation"] = withPassword, p.creationLdif
		checks["LDAP revocation"], sources["LDAP revocation"] = allow("Username"), p.revocationLdif
		if p.rollbackLdif != "" {
			checks["LDAP rollback"], sources["LDAP rollback"] = withPassword, p.rollbackLdif
		}
	}
	for _, name := range []string{"LDAP rotation", "LDAP creation", "LDAP revocation", "LDAP rollback"} {
		if check, ok := checks[name]; ok {
			if err := template.Validate(name, sources[name], template.ValidateOptions{AllowedExpressions: check}); err != nil {
				return nil, errutil.BadRequest("%s", err.Error())
			}
		}
	}
	out := Inputs{}
	for k, v := range in {
		out[k] = v
	}
	out["url"], out["binddn"], out["bindpass"] = p.url, p.binddn, p.bindpass
	if !p.static {
		out["credentialType"] = "dynamic"
	}
	return out, nil
}

func (l LDAP) bind(ctx context.Context, p *ldapInputs) (*ldap.Conn, error) {
	target, err := url.Parse(p.url)
	if err != nil || (target.Scheme != "ldap" && target.Scheme != "ldaps") {
		return nil, errutil.BadRequest("Invalid LDAP URL. Expected ldap:// or ldaps:// with a parseable host.")
	}
	host := strings.TrimSuffix(target.Hostname(), ".")
	if host == "" {
		return nil, errutil.BadRequest("Invalid LDAP URL. Missing host.")
	}
	secure := target.Scheme == "ldaps"
	port := target.Port()
	if port == "" {
		port = map[bool]string{true: "636", false: "389"}[secure]
	}
	dialCtx, cancel := context.WithTimeout(ctx, ldapTimeout)
	defer cancel()
	raw, err := l.Dial(dialCtx, "tcp", net.JoinHostPort(host, port))
	if err != nil {
		return nil, errutil.BadRequest("%s", err.Error())
	}
	if secure {
		tlsConfig := &tls.Config{ServerName: host, MinVersion: tls.VersionTLS12}
		if p.ca != "" {
			pool, err := caPool(p.ca)
			if err != nil {
				raw.Close() //nolint:errcheck // unused connection
				return nil, errutil.BadRequest("%s", err.Error())
			}
			tlsConfig.RootCAs, tlsConfig.InsecureSkipVerify = pool, !p.sslRejectUnauthorized //nolint:gosec // the dynamic secret turned verification off
		}
		secured := tls.Client(raw, tlsConfig)
		if err := secured.HandshakeContext(dialCtx); err != nil {
			raw.Close() //nolint:errcheck // handshake failed
			return nil, errutil.BadRequest("%s", err.Error())
		}
		raw = secured
	}
	conn := ldap.NewConn(raw, secure)
	conn.Start()
	conn.SetTimeout(ldapTimeout)
	if err := conn.Bind(p.binddn, p.bindpass); err != nil {
		conn.Close() //nolint:errcheck // bind failed
		return nil, errutil.BadRequest("%s", ldapMessage(err))
	}
	return conn, nil
}

func ldapMessage(err error) string {
	var e *ldap.Error
	if errors.As(err, &e) && e.Err != nil {
		return e.Err.Error()
	}
	return err.Error()
}

func (l LDAP) ValidateConnection(ctx context.Context, in Inputs, _ string) error {
	p, err := parseLDAPInputs(in)
	if err != nil {
		return err
	}
	conn, err := l.bind(ctx, p)
	if err != nil {
		return connectFailed(errorMessage(err), p.bindpass, p.binddn)
	}
	conn.Close() //nolint:errcheck // probe
	return nil
}

// encodePassword is Active Directory's unicodePwd: the quoted password in UTF-16LE, base64-encoded.
func encodePassword(password string) string {
	units := utf16.Encode([]rune(`"` + password + `"`))
	raw := make([]byte, 0, len(units)*2)
	for _, u := range units {
		raw = append(raw, byte(u), byte(u>>8))
	}
	return base64.StdEncoding.EncodeToString(raw)
}

func renderLDIF(source, username, password string) (string, error) {
	return template.Render(source, map[string]any{
		"Username": username, "Password": password, "EncodedPassword": encodePassword(password),
	}, template.Options{})
}

var ldifDN = regexp.MustCompile(`(?m)^dn:\s*(.+)`)

func (l LDAP) Create(ctx context.Context, req CreateRequest) (*Issued, error) {
	p, err := parseLDAPInputs(req.Inputs)
	if err != nil {
		return nil, err
	}
	conn, err := l.bind(ctx, p)
	if err != nil {
		return nil, err
	}
	defer conn.Close() //nolint:errcheck // unbind
	if p.static {
		match := ldifDN.FindStringSubmatch(p.rotationLdif)
		if match == nil {
			return nil, errutil.BadRequest("Username not found from Ldif")
		}
		return l.rotate(conn, p, match[1])
	}
	username, err := generateUsername(req, usernameOptions{})
	if err != nil {
		return nil, err
	}
	password := randomString(ldapPasswordCharset, 64)
	dns, err := applyRenderedLDIF(conn, p.creationLdif, username, password)
	if err != nil {
		if p.rollbackLdif != "" {
			if _, rollbackErr := applyRenderedLDIF(conn, p.rollbackLdif, username, password); rollbackErr != nil {
				return nil, rollbackErr
			}
		}
		return nil, errutil.BadRequest("%s", sanitize(errorMessage(err).Error(), username, password, p.binddn, p.bindpass))
	}
	return &Issued{EntityID: username, Data: map[string]any{"DN_ARRAY": dns, "USERNAME": username, "PASSWORD": password}}, nil
}

func (l LDAP) rotate(conn *ldap.Conn, p *ldapInputs, username string) (*Issued, error) {
	password := randomString(ldapPasswordCharset, 64)
	dns, err := applyRenderedLDIF(conn, p.rotationLdif, username, password)
	if err != nil {
		return nil, errutil.BadRequest("%s", sanitize(errorMessage(err).Error(), username, password, p.binddn, p.bindpass))
	}
	return &Issued{EntityID: username, Data: map[string]any{"DN_ARRAY": dns, "USERNAME": username, "PASSWORD": password}}, nil
}

// Revoke deletes a dynamic user, or rotates a static entry's password again so the leased one stops working.
func (l LDAP) Revoke(ctx context.Context, req RevokeRequest) (string, error) {
	p, err := parseLDAPInputs(req.Inputs)
	if err != nil {
		return "", err
	}
	conn, err := l.bind(ctx, p)
	if err != nil {
		return "", err
	}
	defer conn.Close() //nolint:errcheck // unbind
	if p.static {
		match := ldifDN.FindStringSubmatch(p.rotationLdif)
		if match == nil {
			return "", errutil.BadRequest("Invalid rotation LDIF, missing DN.")
		}
		issued, err := l.rotate(conn, p, match[1])
		if err != nil {
			return "", err
		}
		return issued.EntityID, nil
	}
	if _, err := applyRenderedLDIF(conn, p.revocationLdif, req.EntityID, ""); err != nil {
		return "", err
	}
	return req.EntityID, nil
}

func (LDAP) Renew(_ context.Context, _ Inputs, entityID string, _ time.Time, _ string) (string, error) {
	return entityID, nil
}

func (LDAP) PersistedLeaseFields() []string { return nil }

func applyRenderedLDIF(conn *ldap.Conn, source, username, password string) ([]string, error) {
	rendered, err := renderLDIF(source, username, password)
	if err != nil {
		return nil, errutil.BadRequest("%s", err.Error())
	}
	entries, err := parseLDIF(rendered)
	if err != nil {
		return nil, errutil.BadRequest(invalidLDIFMessage)
	}
	dns := make([]string, 0, len(entries))
	for _, entry := range entries {
		var opErr error
		switch entry.changeType {
		case "add":
			add := ldap.NewAddRequest(entry.dn, nil)
			for _, attr := range entry.addOrder {
				add.Attribute(attr, []string{entry.add[attr]})
			}
			opErr = conn.Add(add)
		case "modify":
			modify := ldap.NewModifyRequest(entry.dn, nil)
			for _, change := range entry.changes {
				switch change.op {
				case "add":
					modify.Add(change.attr, change.values)
				case "delete":
					modify.Delete(change.attr, change.values)
				default:
					modify.Replace(change.attr, change.values)
				}
			}
			opErr = conn.Modify(modify)
		case "delete":
			opErr = conn.Del(ldap.NewDelRequest(entry.dn, nil))
		default:
			return nil, errutil.BadRequest("Unsupported operation type %s", entry.changeType)
		}
		if opErr != nil {
			return nil, errutil.BadRequest("%s", ldapMessage(opErr))
		}
		dns = append(dns, entry.dn)
	}
	return dns, nil
}

type ldifChange struct {
	op     string
	attr   string
	values []string
}

type ldifEntry struct {
	dn         string
	changeType string
	// add holds one value per attribute: like the TS port, a repeated attribute keeps its last value.
	add      map[string]string
	addOrder []string
	changes  []ldifChange
}

// parseLDIF reads the change records the TS ldif parser accepts: dn, changetype add/modify/delete,
// "attr: value" and base64 "attr:: value" lines, folded continuation lines, and "-" separated modify blocks.
func parseLDIF(source string) ([]ldifEntry, error) {
	var lines []string
	scanner := bufio.NewScanner(strings.NewReader(source))
	for scanner.Scan() {
		line := strings.TrimRight(scanner.Text(), "\r")
		if strings.HasPrefix(line, " ") && len(lines) > 0 && lines[len(lines)-1] != "" {
			lines[len(lines)-1] += line[1:]
			continue
		}
		if strings.HasPrefix(line, "#") {
			continue
		}
		lines = append(lines, line)
	}
	var entries []ldifEntry
	var current *ldifEntry
	var change *ldifChange
	flush := func() {
		if current != nil {
			if change != nil {
				current.changes = append(current.changes, *change)
			}
			entries = append(entries, *current)
		}
		current, change = nil, nil
	}
	for _, line := range lines {
		if strings.TrimSpace(line) == "" {
			flush()
			continue
		}
		if strings.TrimSpace(line) == "-" {
			if current != nil && change != nil {
				current.changes = append(current.changes, *change)
				change = nil
			}
			continue
		}
		key, value, err := ldifLine(line)
		if err != nil {
			return nil, err
		}
		if current == nil {
			if key == "version" {
				continue
			}
			if key != "dn" {
				return nil, fmt.Errorf("expected dn, got %q", key)
			}
			current = &ldifEntry{dn: value, add: map[string]string{}}
			continue
		}
		switch {
		case key == "changetype":
			current.changeType = value
		case current.changeType == "modify" && change == nil && (key == "add" || key == "delete" || key == "replace"):
			change = &ldifChange{op: key, attr: value}
		case current.changeType == "modify" && change != nil:
			change.values = append(change.values, value)
		case current.changeType == "add" || current.changeType == "":
			if current.changeType == "" {
				current.changeType = "add"
			}
			if _, seen := current.add[key]; !seen {
				current.addOrder = append(current.addOrder, key)
			}
			current.add[key] = value
		default:
			return nil, fmt.Errorf("unexpected line %q", line)
		}
	}
	flush()
	if len(entries) == 0 {
		return nil, fmt.Errorf("no entries")
	}
	return entries, nil
}

func ldifLine(line string) (key, value string, err error) {
	idx := strings.Index(line, ":")
	if idx <= 0 {
		return "", "", fmt.Errorf("invalid line %q", line)
	}
	key, rest := line[:idx], line[idx+1:]
	if strings.HasPrefix(rest, ":") {
		decoded, err := base64.StdEncoding.DecodeString(strings.TrimSpace(rest[1:]))
		if err != nil {
			return "", "", err
		}
		return key, string(decoded), nil
	}
	return key, strings.TrimSpace(rest), nil
}
