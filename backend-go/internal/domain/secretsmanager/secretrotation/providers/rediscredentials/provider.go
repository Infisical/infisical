// Package rediscredentials rotates Redis ACL users: each rotation creates a new user with a generated
// name and password and deletes the inactive one, signing in with the app connection's own user.
package rediscredentials

import (
	"context"
	"encoding/json"
	"strings"
	"time"

	"github.com/infisical/api/internal/domain/secretsmanager/secretrotation/providers/password"
	"github.com/infisical/api/internal/platform/errutil"
)

// Credential is one generated ACL user, stored in the rotation's generated credentials.
type Credential struct {
	Username string `json:"username"`
	Password string `json:"password"`
}

// Server reaches the connection's Redis server.
type Server interface {
	// Command runs one command signed in as the connection's user.
	Command(ctx context.Context, args ...string) error
	// Ping signs in as c.
	Ping(ctx context.Context, c Credential) error
}

type parameters struct {
	PasswordRequirements *password.Requirements `json:"passwordRequirements"`
	PermissionScope      string                 `json:"permissionScope"`
}

var usernameRequirements = password.Requirements{
	Length:   32,
	Required: password.RequiredCharacters{Digits: 5, Uppercase: 5, Lowercase: 5},
}

// Redis may still be replicating one ACL change when the next arrives.
const revokeInterval = time.Second

type Provider struct {
	server       Server
	scope        []string
	requirements password.Requirements
	// wait is time.Sleep bounded by ctx; tests replace it.
	wait func(ctx context.Context, d time.Duration) error
}

func New(server Server, rawParameters json.RawMessage) (*Provider, error) {
	var params parameters
	if err := json.Unmarshal(rawParameters, &params); err != nil {
		return nil, errutil.InternalServer("Failed to read secret rotation parameters").WithErr(err)
	}
	requirements := password.Default
	if params.PasswordRequirements != nil {
		requirements = *params.PasswordRequirements
	}
	return &Provider{
		server: server,
		// The scope is user input: passing each word as its own argument keeps it from adding commands.
		scope:        strings.Split(params.PermissionScope, " "),
		requirements: requirements,
		wait:         sleep,
	}, nil
}

// Issue creates the first ACL user.
func (p *Provider) Issue(ctx context.Context, _ json.RawMessage) (json.RawMessage, error) {
	c, err := p.createUser(ctx)
	if err != nil {
		return nil, err
	}
	return json.Marshal(c)
}

// Rotate creates a new ACL user and deletes the inactive one.
func (p *Provider) Rotate(ctx context.Context, _, inactive json.RawMessage) (json.RawMessage, error) {
	c, err := p.createUser(ctx)
	if err != nil {
		return nil, err
	}
	if inactive != nil {
		var old Credential
		if err := json.Unmarshal(inactive, &old); err != nil {
			return nil, errutil.InternalServer("Failed to read secret rotation credentials").WithErr(err)
		}
		if old.Username != "" {
			if err := p.deleteUser(ctx, old.Username); err != nil {
				return nil, err
			}
		}
	}
	return json.Marshal(c)
}

// Revoke deletes the given ACL users.
func (p *Provider) Revoke(ctx context.Context, generated []json.RawMessage) error {
	for _, raw := range generated {
		var c Credential
		if err := json.Unmarshal(raw, &c); err != nil {
			return errutil.InternalServer("Failed to read secret rotation credentials").WithErr(err)
		}
		if err := p.deleteUser(ctx, c.Username); err != nil {
			return err
		}
		if err := p.wait(ctx, revokeInterval); err != nil {
			return err
		}
	}
	return nil
}

// Check signs in with the active credentials.
func (p *Provider) Check(ctx context.Context, active json.RawMessage) error {
	var c Credential
	if err := json.Unmarshal(active, &c); err != nil {
		return errutil.InternalServer("Failed to read secret rotation credentials").WithErr(err)
	}
	return password.Redact(p.server.Ping(ctx, c), c.Password)
}

func (p *Provider) createUser(ctx context.Context) (Credential, error) {
	username, err := password.Generate(usernameRequirements)
	if err != nil {
		return Credential{}, err
	}
	generated, err := password.Generate(p.requirements)
	if err != nil {
		return Credential{}, err
	}
	args := append([]string{"ACL", "SETUSER", username, ">" + generated, "on"}, p.scope...)
	if err := p.server.Command(ctx, args...); err != nil {
		return Credential{}, errutil.BadRequest("Unable to rotate credentials: %s", password.RedactedMessage(err, generated))
	}
	return Credential{Username: username, Password: generated}, nil
}

func (p *Provider) deleteUser(ctx context.Context, username string) error {
	if err := p.server.Command(ctx, "ACL", "DELUSER", username); err != nil {
		return errutil.BadRequest("Unable to revoke credential: %s", password.RedactedMessage(err, username))
	}
	return nil
}

func sleep(ctx context.Context, d time.Duration) error {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-t.C:
		return nil
	}
}
