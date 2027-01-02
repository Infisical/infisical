// Package ldappassword rotates the password of one Active Directory principal over LDAPS. A rotation
// either signs in as the app connection's principal (and, when it rotates that principal, stores the new
// password on the connection) or as the target principal itself with its current password.
package ldappassword

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"unicode/utf16"

	"github.com/go-ldap/ldap/v3"

	"github.com/infisical/api/internal/domain/secretsmanager/secretrotation/providers/password"
	"github.com/infisical/api/internal/platform/errutil"
)

// Credential is a principal and its generated password, stored in the rotation's generated credentials.
type Credential struct {
	DN       string `json:"dn"`
	Password string `json:"password"`
}

// Connection is the app connection the rotation runs through.
type Connection struct {
	Provider string
	URL      string
	DN       string
	Password string
}

// Directory reaches the connection's LDAP server.
type Directory interface {
	// Modify signs in as login, or as the connection's principal when login is nil, finds the entry dn
	// names (a DN or a user principal name) and applies the request modify builds for it.
	Modify(ctx context.Context, login *Credential, dn string, modify func(entryDN string) *ldap.ModifyRequest) error
	// Verify signs in as c.
	Verify(ctx context.Context, c Credential) error
	// SaveConnectionPassword stores a new password for the connection's principal.
	SaveConnectionPassword(ctx context.Context, password string) error
}

type Method string

const (
	MethodConnectionPrincipal Method = "connection-principal"
	MethodTargetPrincipal     Method = "target-principal"
)

const providerActiveDirectory = "active-directory"

type parameters struct {
	DN                   string                 `json:"dn"`
	PasswordRequirements *password.Requirements `json:"passwordRequirements"`
	RotationMethod       Method                 `json:"rotationMethod"`
}

type temporaryParameters struct {
	Password string `json:"password"`
}

type Provider struct {
	directory    Directory
	connection   Connection
	params       parameters
	requirements password.Requirements
	activeIndex  int
}

func New(directory Directory, connection Connection, rawParameters json.RawMessage, activeIndex int) (*Provider, error) {
	var params parameters
	if err := json.Unmarshal(rawParameters, &params); err != nil {
		return nil, errutil.InternalServer("Failed to read secret rotation parameters").WithErr(err)
	}
	requirements := password.Default
	if params.PasswordRequirements != nil {
		requirements = *params.PasswordRequirements
	}
	return &Provider{directory: directory, connection: connection, params: params, requirements: requirements, activeIndex: activeIndex}, nil
}

// Issue sets the first password. A target principal signs in with the password given at creation.
func (p *Provider) Issue(ctx context.Context, rawTemporary json.RawMessage) (json.RawMessage, error) {
	var current string
	if p.params.RotationMethod == MethodTargetPrincipal && len(rawTemporary) > 0 && string(rawTemporary) != "null" {
		var temporary temporaryParameters
		if err := json.Unmarshal(rawTemporary, &temporary); err != nil {
			return nil, errutil.InternalServer("Failed to read secret rotation parameters").WithErr(err)
		}
		current = temporary.Password
	}
	return p.rotate(ctx, current)
}

// Rotate sets a new password. A target principal signs in with its active password.
func (p *Provider) Rotate(ctx context.Context, active, _ json.RawMessage) (json.RawMessage, error) {
	current, err := p.targetPassword(active)
	if err != nil {
		return nil, err
	}
	return p.rotate(ctx, current)
}

// Revoke sets a password nobody knows, signing in as a target principal with its active password.
func (p *Provider) Revoke(ctx context.Context, generated []json.RawMessage) error {
	var current string
	if p.activeIndex < len(generated) {
		var err error
		if current, err = p.targetPassword(generated[p.activeIndex]); err != nil {
			return err
		}
	}
	_, err := p.rotate(ctx, current)
	return err
}

// Check signs in with the active credentials.
func (p *Provider) Check(ctx context.Context, active json.RawMessage) error {
	var c Credential
	if err := json.Unmarshal(active, &c); err != nil {
		return errutil.InternalServer("Failed to read secret rotation credentials").WithErr(err)
	}
	return p.verify(ctx, c)
}

func (p *Provider) targetPassword(raw json.RawMessage) (string, error) {
	if p.params.RotationMethod != MethodTargetPrincipal || raw == nil {
		return "", nil
	}
	var c Credential
	if err := json.Unmarshal(raw, &c); err != nil {
		return "", errutil.InternalServer("Failed to read secret rotation credentials").WithErr(err)
	}
	return c.Password, nil
}

func (p *Provider) rotate(ctx context.Context, current string) (json.RawMessage, error) {
	if !strings.HasPrefix(p.connection.URL, "ldaps") {
		return nil, errors.New("Password Rotation requires an LDAPS connection")
	}
	rotatesConnection := p.connection.DN == p.params.DN
	generated, err := password.Generate(p.requirements)
	if err != nil {
		return nil, err
	}
	if p.connection.Provider != providerActiveDirectory {
		return nil, fmt.Errorf("Unhandled provider: %s", p.connection.Provider)
	}
	var login *Credential
	changes := func(entryDN string) *ldap.ModifyRequest { return PasswordReset(entryDN, generated) }
	if rotatesConnection || current != "" {
		old := current
		if old == "" {
			old = p.connection.Password
		}
		changes = func(entryDN string) *ldap.ModifyRequest { return PasswordChange(entryDN, old, generated) }
	}
	if current != "" {
		login = &Credential{DN: p.params.DN, Password: current}
	}
	if err := p.directory.Modify(ctx, login, p.params.DN, changes); err != nil {
		return nil, password.Redact(fmt.Errorf("Provider Modify Error \u2014 %w", err), generated, current)
	}
	next := Credential{DN: p.params.DN, Password: generated}
	if err := p.verify(ctx, next); err != nil {
		return nil, err
	}
	if rotatesConnection {
		if err := p.directory.SaveConnectionPassword(ctx, generated); err != nil {
			return nil, err
		}
	}
	return json.Marshal(next)
}

func (p *Provider) verify(ctx context.Context, c Credential) error {
	if err := p.directory.Verify(ctx, c); err != nil {
		return errors.New(password.RedactedMessage(fmt.Errorf("Failed to verify credentials - %w", err), c.Password))
	}
	return nil
}

// PasswordChange deletes the current unicodePwd value and adds the new one, which any principal may do
// for itself.
func PasswordChange(entryDN, current, next string) *ldap.ModifyRequest {
	req := ldap.NewModifyRequest(entryDN, nil)
	req.Delete("unicodePwd", []string{encodePassword(current)})
	req.Add("unicodePwd", []string{encodePassword(next)})
	return req
}

// PasswordReset replaces unicodePwd without the current value, which needs reset rights.
func PasswordReset(entryDN, next string) *ldap.ModifyRequest {
	req := ldap.NewModifyRequest(entryDN, nil)
	req.Replace("unicodePwd", []string{encodePassword(next)})
	return req
}

// Active Directory takes the password quoted and encoded as UTF-16LE.
func encodePassword(p string) string {
	units := utf16.Encode([]rune(`"` + p + `"`))
	out := make([]byte, 2*len(units))
	for i, u := range units {
		binary.LittleEndian.PutUint16(out[2*i:], u)
	}
	return string(out)
}
