package service

import (
	"context"
	"database/sql"
	"encoding/json"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/platform/errutil"
)

// SQLLogin signs in as another user than the one the connection stores.
type SQLLogin struct {
	Username string
	Password string
}

// SQLServer is where a connection's credentials point.
type SQLServer struct {
	Host     string
	Username string
	Database string
}

// RunSQL runs work in one transaction on the SQL server a connection's credentials point at,
// signed in as login when it is set.
func (l *Lookups) RunSQL(ctx context.Context, app models.App, credentials []byte, login *SQLLogin, work func(ctx context.Context, tx *sql.Tx, server SQLServer) error) error {
	if l.deps.Dial == nil {
		return errutil.NotImplemented("The app connection egress dialer is not available").WithShownMessage()
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(credentials, &fields); err != nil {
		return errutil.InternalServer("Failed to read app connection credentials").WithErr(err)
	}
	c, err := parseProtocolCredentials(fields, app, "username-and-password")
	if err != nil {
		return err
	}
	tlsConfig, err := c.tlsConfig(fields)
	if err != nil {
		return err
	}
	database, err := requiredCredential(fields, "database", "Database")
	if err != nil {
		return err
	}
	server := SQLServer{Host: c.host, Username: c.username, Database: database}
	if login != nil {
		c.username, c.password = login.Username, login.Password
	}
	return l.withSQLTransaction(ctx, app, c, tlsConfig, database, func(tx *sql.Tx) error {
		return work(ctx, tx, server)
	})
}

// AlterLoginStatement sets a SQL user's password, quoting the user for the server's dialect.
func AlterLoginStatement(app models.App, username, password string) string {
	return alterLoginStatement(app, username, password)
}

// RoleUsername is the user ALTER statements name on host.
func RoleUsername(username, host string) string { return roleUsername(username, host) }

// EgressMessage is the message shown when err is a blocked outbound connection, else "".
func EgressMessage(err error) string { return egressMessage(err) }
