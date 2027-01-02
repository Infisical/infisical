// Package unixlinuxlocalaccount rotates the password of a local account on a Unix or Linux host
// over SSH. passwd only talks to a terminal, so each change is a scripted conversation with a
// pseudo-terminal (expect.go); the new password is then verified by signing in as the account, or
// with su when the host refuses password logins over SSH.
package unixlinuxlocalaccount

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"

	"github.com/infisical/api/internal/domain/secretsmanager/secretrotation/providers/password"
	"github.com/infisical/api/internal/platform/errutil"
)

// Credential is the account's username and password, stored in the rotation's generated credentials.
type Credential struct {
	Username string `json:"username"`
	Password string `json:"password"`
}

// Login signs in to the host as a user other than the app connection's.
type Login struct {
	Username string
	Password string
}

// Host is an SSH session to the host.
type Host interface {
	// Exec runs a command without a terminal.
	Exec(ctx context.Context, command string) (stdout, stderr string, exitCode int, err error)
	// Terminal starts a command with a pseudo-terminal.
	Terminal(ctx context.Context, command string) (Terminal, error)
	Close() error
}

// Dialer opens SSH sessions to the connection's host, directly or through its gateway.
type Dialer interface {
	// Connect signs in as login, or as the app connection's user when login is nil.
	Connect(ctx context.Context, login *Login) (Host, error)
}

// Connection is what the rotation reads from the SSH app connection.
type Connection struct {
	Username string
	// Password is empty when the connection signs in with an SSH key.
	Password     string
	BlockedUsers string
}

type RotationMethod string

const (
	LoginAsTarget RotationMethod = "login-as-target"
	LoginAsRoot   RotationMethod = "login-as-root"
)

type parameters struct {
	Username             string                 `json:"username"`
	PasswordRequirements *password.Requirements `json:"passwordRequirements"`
	RotationMethod       RotationMethod         `json:"rotationMethod"`
	UseSudo              bool                   `json:"useSudo"`
}

type Provider struct {
	dialer       Dialer
	connection   Connection
	params       parameters
	requirements password.Requirements
	activeIndex  int
}

func New(dialer Dialer, connection Connection, rawParameters json.RawMessage, activeIndex int) (*Provider, error) {
	var params parameters
	if err := json.Unmarshal(rawParameters, &params); err != nil {
		return nil, errutil.InternalServer("Failed to read secret rotation parameters").WithErr(err)
	}
	if params.RotationMethod == "" {
		params.RotationMethod = LoginAsRoot
	}
	requirements := password.Default
	if params.PasswordRequirements != nil {
		requirements = *params.PasswordRequirements
	}
	return &Provider{dialer: dialer, connection: connection, params: params, requirements: requirements, activeIndex: activeIndex}, nil
}

func (p *Provider) Issue(ctx context.Context, temporaryParameters json.RawMessage) (json.RawMessage, error) {
	var temporary struct {
		Password string `json:"password"`
	}
	if len(temporaryParameters) > 0 {
		if err := json.Unmarshal(temporaryParameters, &temporary); err != nil {
			return nil, errutil.InternalServer("Failed to read secret rotation parameters").WithErr(err)
		}
	}
	return p.rotate(ctx, temporary.Password)
}

func (p *Provider) Rotate(ctx context.Context, active, _ json.RawMessage) (json.RawMessage, error) {
	var c Credential
	if err := json.Unmarshal(active, &c); err != nil {
		return nil, errutil.InternalServer("Failed to read secret rotation credentials").WithErr(err)
	}
	return p.rotate(ctx, c.Password)
}

// Revoke sets a password nobody knows, since the account itself cannot be removed.
func (p *Provider) Revoke(ctx context.Context, generated []json.RawMessage) error {
	if p.activeIndex < 0 || p.activeIndex >= len(generated) {
		return errutil.InternalServer("Failed to read secret rotation credentials")
	}
	var c Credential
	if err := json.Unmarshal(generated[p.activeIndex], &c); err != nil {
		return errutil.InternalServer("Failed to read secret rotation credentials").WithErr(err)
	}
	_, err := p.rotate(ctx, c.Password)
	return err
}

func (p *Provider) Check(ctx context.Context, active json.RawMessage) error {
	var c Credential
	if err := json.Unmarshal(active, &c); err != nil {
		return errutil.InternalServer("Failed to read secret rotation credentials").WithErr(err)
	}
	return p.verify(ctx, c.Username, c.Password)
}

func (p *Provider) rotate(ctx context.Context, currentPassword string) (json.RawMessage, error) {
	newPassword, err := password.Generate(p.requirements)
	if err != nil {
		return nil, err
	}
	username := p.params.Username
	if username == p.connection.Username {
		return nil, errutil.BadRequest("Provided username is used in Infisical app connections.")
	}
	if p.connection.BlockedUsers != "" {
		for _, blocked := range strings.Split(p.connection.BlockedUsers, ",") {
			if strings.EqualFold(strings.TrimSpace(blocked), username) {
				return nil, errutil.BadRequest("Username '%s' is blocked from rotation by the SSH connection configuration.", username)
			}
		}
	}
	selfRotation := p.params.RotationMethod == LoginAsTarget && currentPassword != ""
	var login *Login
	if selfRotation {
		login = &Login{Username: username, Password: currentPassword}
	}
	host, err := p.dialer.Connect(ctx, login)
	if err != nil {
		return nil, err
	}
	if selfRotation {
		err = p.changeSelfPassword(ctx, host, currentPassword, newPassword)
	} else {
		err = p.changeManagedPassword(ctx, host, username, newPassword)
	}
	_ = host.Close()
	if err != nil {
		return nil, err
	}
	if err := p.verify(ctx, username, newPassword); err != nil {
		return nil, err
	}
	return json.Marshal(Credential{Username: username, Password: newPassword})
}

func (p *Provider) changeSelfPassword(ctx context.Context, host Host, currentPassword, newPassword string) error {
	term, err := host.Terminal(ctx, "LC_ALL=C passwd")
	if err != nil {
		return err
	}
	return runSelfPasswordChange(ctx, term, currentPassword, newPassword)
}

func (p *Provider) changeManagedPassword(ctx context.Context, host Host, username, newPassword string) error {
	aix, err := isAixHost(ctx, host)
	if err != nil {
		return err
	}
	var flags *aixFlags
	if aix {
		flags = &aixFlags{targetUsername: username, useSudo: p.params.UseSudo, run: func(ctx context.Context, command string) (commandResult, error) {
			term, err := host.Terminal(ctx, "LC_ALL=C "+p.sudoPrefix()+command)
			if err != nil {
				return commandResult{}, err
			}
			return runAdminCommand(ctx, term, p.connection.Password)
		}}
		if err := flags.ensureWritable(ctx); err != nil {
			return err
		}
	}
	term, err := host.Terminal(ctx, "LC_ALL=C "+p.sudoPrefix()+"passwd "+username)
	if err != nil {
		return err
	}
	if err := runManagedPasswordChange(ctx, term, newPassword, p.connection.Password); err != nil {
		return err
	}
	if flags != nil {
		return flags.clearAdminChange(ctx)
	}
	return nil
}

func (p *Provider) sudoPrefix() string {
	if p.params.UseSudo {
		return sudo + " "
	}
	return ""
}

func isAixHost(ctx context.Context, host Host) (bool, error) {
	ctx, cancel := context.WithTimeout(ctx, shellTimeout)
	defer cancel()
	stdout, _, exitCode, err := host.Exec(ctx, "uname -s")
	if err != nil {
		return false, fmt.Errorf("Could not detect the host's operating system, so the password was not changed: %s", err.Error())
	}
	// A failing uname is taken as a host that is not AIX.
	return exitCode == 0 && strings.TrimSpace(stdout) == "AIX", nil
}

// verify signs in as the account; when the host refuses that, it signs in as the app connection's
// user and switches to the account with su.
func (p *Provider) verify(ctx context.Context, username, pw string) error {
	host, err := p.dialer.Connect(ctx, &Login{Username: username, Password: pw})
	if err == nil {
		_ = host.Close()
		return nil
	}
	directErr := err.Error()
	suErr := p.verifyWithSu(ctx, username, pw)
	if suErr == nil {
		return nil
	}
	return fmt.Errorf("Failed to verify credentials. Direct SSH login failed: %s. Fallback su verification also failed: %s", directErr, suErr.Error())
}

func (p *Provider) verifyWithSu(ctx context.Context, username, pw string) error {
	host, err := p.dialer.Connect(ctx, nil)
	if err != nil {
		return err
	}
	defer host.Close() //nolint:errcheck // The session only verified a login.
	term, err := host.Terminal(ctx, "LC_ALL=C su - "+username)
	if err != nil {
		return err
	}
	return runSuLoginVerification(ctx, term, username, pw)
}
