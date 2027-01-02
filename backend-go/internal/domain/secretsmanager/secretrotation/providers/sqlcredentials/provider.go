// Package sqlcredentials rotates the passwords of two existing SQL users in turn (PostgreSQL, MySQL,
// Microsoft SQL Server and OracleDB), signing in with the app connection's own user to change them.
package sqlcredentials

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"

	"github.com/infisical/api/internal/domain/secretsmanager/secretrotation/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretrotation/providers/password"
	"github.com/infisical/api/internal/platform/errutil"
)

// Credential is one generated SQL login, stored in the rotation's generated credentials.
type Credential struct {
	Username string `json:"username"`
	Password string `json:"password"`
}

// Server is where the app connection points and the user it signs in as.
type Server struct {
	Host     string
	Username string
	Database string
}

// Runner reaches the connection's SQL server.
type Runner interface {
	Server() Server
	// Run runs work in one transaction, signed in as login when it is set.
	Run(ctx context.Context, login *Credential, work func(ctx context.Context, tx *sql.Tx) error) error
	// AlterLogin is the dialect's statement that sets a user's password.
	AlterLogin(username, password string) string
	// RoleUsername is the user ALTER statements name on the connection's host.
	RoleUsername(username string) string
	// PingStatement checks that a login works.
	PingStatement() string
}

type parameters struct {
	Username1            string                `json:"username1"`
	Username2            string                `json:"username2"`
	RotationStatement    *string               `json:"rotationStatement"`
	PasswordRequirements *password.Requirements `json:"passwordRequirements"`
}

type Provider struct {
	runner       Runner
	params       parameters
	requirements password.Requirements
}

// New validates the rotation's usernames against the connection's user, whose password must never change.
func New(runner Runner, rawParameters json.RawMessage, oracle bool) (*Provider, error) {
	var params parameters
	if err := json.Unmarshal(rawParameters, &params); err != nil {
		return nil, errutil.InternalServer("Failed to read secret rotation parameters").WithErr(err)
	}
	connectionRole := runner.RoleUsername(runner.Server().Username)
	if runner.RoleUsername(params.Username1) == connectionRole || runner.RoleUsername(params.Username2) == connectionRole {
		return nil, errutil.BadRequest("Rotation username cannot be the same as the connection username. The connection credentials are used to execute rotation operations and changing their password would break the connection.")
	}
	requirements := password.Default
	if oracle {
		requirements = password.Oracle
	}
	if params.PasswordRequirements != nil {
		requirements = *params.PasswordRequirements
	}
	return &Provider{runner: runner, params: params, requirements: requirements}, nil
}

// Issue sets new passwords for both users, so their old passwords stop working, and returns the first.
func (p *Provider) Issue(ctx context.Context) (json.RawMessage, error) {
	first, err := p.newCredential(p.params.Username1)
	if err != nil {
		return nil, err
	}
	set := []Credential{first}
	// MySQL dual-password rotation names one user twice; setting it again would lose the first password.
	if p.params.Username1 != p.params.Username2 {
		second, err := p.newCredential(p.params.Username2)
		if err != nil {
			return nil, err
		}
		set = append(set, second)
	}
	if err := p.setPasswords(ctx, set); err != nil {
		return nil, err
	}
	for _, c := range set {
		if err := p.validate(ctx, c); err != nil {
			return nil, err
		}
	}
	return json.Marshal(set[0])
}

// Rotate sets a new password for the user that is not active and checks it works.
func (p *Provider) Rotate(ctx context.Context, activeIndex int) (json.RawMessage, error) {
	username := p.params.Username1
	if activeIndex == 0 {
		username = p.params.Username2
	}
	next, err := p.newCredential(username)
	if err != nil {
		return nil, err
	}
	if err := p.setPasswords(ctx, []Credential{next}); err != nil {
		return nil, err
	}
	if err := p.validate(ctx, next); err != nil {
		return nil, err
	}
	return json.Marshal(next)
}

// Revoke sets passwords nobody knows for the given users.
func (p *Provider) Revoke(ctx context.Context, generated []json.RawMessage) error {
	set := make([]Credential, 0, len(generated))
	for _, raw := range generated {
		var c Credential
		if err := json.Unmarshal(raw, &c); err != nil {
			return errutil.InternalServer("Failed to read secret rotation credentials").WithErr(err)
		}
		fresh, err := p.newCredential(c.Username)
		if err != nil {
			return err
		}
		set = append(set, fresh)
	}
	return p.setPasswords(ctx, set)
}

// Check signs in with the active credentials.
func (p *Provider) Check(ctx context.Context, active json.RawMessage) error {
	var c Credential
	if err := json.Unmarshal(active, &c); err != nil {
		return errutil.InternalServer("Failed to read secret rotation credentials").WithErr(err)
	}
	return p.validate(ctx, c)
}

// SecretsPayload maps a credential onto the rotation's username and password secrets.
func SecretsPayload(mapping models.SecretsMapping, generated json.RawMessage) ([]SecretValue, error) {
	var c Credential
	if err := json.Unmarshal(generated, &c); err != nil {
		return nil, errutil.InternalServer("Failed to read secret rotation credentials").WithErr(err)
	}
	usernameKey, _ := mapping.Key("username")
	passwordKey, _ := mapping.Key("password")
	return []SecretValue{{Key: usernameKey, Value: c.Username}, {Key: passwordKey, Value: c.Password}}, nil
}

type SecretValue struct {
	Key   string
	Value string
}

func (p *Provider) newCredential(username string) (Credential, error) {
	generated, err := password.Generate(p.requirements)
	if err != nil {
		return Credential{}, err
	}
	return Credential{Username: username, Password: generated}, nil
}

func (p *Provider) setPasswords(ctx context.Context, set []Credential) error {
	database := p.runner.Server().Database
	err := p.runner.Run(ctx, nil, func(ctx context.Context, tx *sql.Tx) error {
		for _, c := range set {
			for _, statement := range p.statements(c, database) {
				if _, err := tx.ExecContext(ctx, statement); err != nil {
					return err
				}
			}
		}
		return nil
	})
	return redact(err, set)
}

func (p *Provider) statements(c Credential, database string) []string {
	username := p.runner.RoleUsername(c.Username)
	if p.params.RotationStatement == nil {
		return []string{p.runner.AlterLogin(username, c.Password)}
	}
	rendered := RenderStatement(*p.params.RotationStatement, map[string]string{
		"username": username, "password": c.Password, "database": database,
	})
	var statements []string
	for _, statement := range strings.Split(rendered, ";") {
		if statement != "" {
			statements = append(statements, statement)
		}
	}
	return statements
}

func (p *Provider) validate(ctx context.Context, c Credential) error {
	err := p.runner.Run(ctx, &c, func(ctx context.Context, tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, p.runner.PingStatement())
		return err
	})
	return redact(err, []Credential{c})
}

// redact keeps generated passwords out of the error, which is stored and shown as the rotation's last message.
func redact(err error, set []Credential) error {
	if err == nil {
		return nil
	}
	var refusal *errutil.Error
	if errors.As(err, &refusal) {
		return err
	}
	message := err.Error()
	if message == "" {
		message = "Unknown error"
	}
	for _, c := range set {
		message = strings.ReplaceAll(message, c.Password, "*******************")
	}
	return errors.New(message)
}
