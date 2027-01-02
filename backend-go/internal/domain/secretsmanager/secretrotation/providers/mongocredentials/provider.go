// Package mongocredentials rotates the passwords of two existing MongoDB users in turn, signing in with
// the app connection's own user to change them.
package mongocredentials

import (
	"context"
	"encoding/json"

	"github.com/infisical/api/internal/domain/secretsmanager/secretrotation/providers/password"
	"github.com/infisical/api/internal/platform/errutil"
)

// Credential is one MongoDB user and its generated password.
type Credential struct {
	Username string `json:"username"`
	Password string `json:"password"`
}

// Server reaches the connection's MongoDB database.
type Server interface {
	// UpdatePasswords signs in as the connection's user and sets each user's password.
	UpdatePasswords(ctx context.Context, set []Credential) error
	// Ping signs in as c.
	Ping(ctx context.Context, c Credential) error
}

type parameters struct {
	Username1 string `json:"username1"`
	Username2 string `json:"username2"`
}

type Provider struct {
	server      Server
	params      parameters
	activeIndex int
}

func New(server Server, rawParameters json.RawMessage, activeIndex int) (*Provider, error) {
	var params parameters
	if err := json.Unmarshal(rawParameters, &params); err != nil {
		return nil, errutil.InternalServer("Failed to read secret rotation parameters").WithErr(err)
	}
	return &Provider{server: server, params: params, activeIndex: activeIndex}, nil
}

// Issue sets new passwords for both users, so their old passwords stop working, and returns the first.
func (p *Provider) Issue(ctx context.Context, _ json.RawMessage) (json.RawMessage, error) {
	set, err := newCredentials(p.params.Username1, p.params.Username2)
	if err != nil {
		return nil, err
	}
	if err := p.updatePasswords(ctx, set); err != nil {
		return nil, err
	}
	for _, c := range set {
		if err := p.ping(ctx, c); err != nil {
			return nil, err
		}
	}
	return json.Marshal(set[0])
}

// Rotate sets a new password for the user that is not active and checks it works.
func (p *Provider) Rotate(ctx context.Context, _, _ json.RawMessage) (json.RawMessage, error) {
	username := p.params.Username1
	if p.activeIndex == 0 {
		username = p.params.Username2
	}
	set, err := newCredentials(username)
	if err != nil {
		return nil, err
	}
	if err := p.updatePasswords(ctx, set); err != nil {
		return nil, err
	}
	if err := p.ping(ctx, set[0]); err != nil {
		return nil, err
	}
	return json.Marshal(set[0])
}

// Revoke sets passwords nobody knows for the given users.
func (p *Provider) Revoke(ctx context.Context, generated []json.RawMessage) error {
	usernames := make([]string, 0, len(generated))
	for _, raw := range generated {
		var c Credential
		if err := json.Unmarshal(raw, &c); err != nil {
			return errutil.InternalServer("Failed to read secret rotation credentials").WithErr(err)
		}
		usernames = append(usernames, c.Username)
	}
	set, err := newCredentials(usernames...)
	if err != nil {
		return err
	}
	return p.updatePasswords(ctx, set)
}

// Check signs in with the active credentials.
func (p *Provider) Check(ctx context.Context, active json.RawMessage) error {
	var c Credential
	if err := json.Unmarshal(active, &c); err != nil {
		return errutil.InternalServer("Failed to read secret rotation credentials").WithErr(err)
	}
	return p.ping(ctx, c)
}

func newCredentials(usernames ...string) ([]Credential, error) {
	set := make([]Credential, len(usernames))
	for i, username := range usernames {
		generated, err := password.Generate(password.Default)
		if err != nil {
			return nil, err
		}
		set[i] = Credential{Username: username, Password: generated}
	}
	return set, nil
}

func (p *Provider) updatePasswords(ctx context.Context, set []Credential) error {
	passwords := make([]string, len(set))
	for i, c := range set {
		passwords[i] = c.Password
	}
	return password.Redact(p.server.UpdatePasswords(ctx, set), passwords...)
}

func (p *Provider) ping(ctx context.Context, c Credential) error {
	return password.Redact(p.server.Ping(ctx, c), c.Password)
}
