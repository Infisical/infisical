package service

import (
	"context"
	"crypto/tls"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/platform/crypto/nanoid"
	"github.com/infisical/api/internal/platform/errutil"
)

const planetScaleHostSuffix = ".psdb.cloud"

// roleUsername strips the branch suffix PlanetScale requires in the login name (`<user>.<branch>`)
// from the role a password statement changes. Dotted names on other hosts are real names.
func roleUsername(username, host string) string {
	if strings.HasSuffix(strings.ToLower(host), planetScaleHostSuffix) {
		if i := strings.Index(username, "."); i >= 0 {
			return username[:i]
		}
	}
	return username
}

// alterLoginStatement sets a role's password in the app's dialect. The password is alphanumeric.
func alterLoginStatement(app models.App, username, password string) string {
	switch app {
	case models.AppMsSql:
		return fmt.Sprintf("ALTER LOGIN [%s] WITH PASSWORD = '%s';", strings.ReplaceAll(username, "]", "]]"), password)
	case models.AppMySql:
		return fmt.Sprintf("ALTER USER `%s`@'%%' IDENTIFIED BY '%s';", strings.ReplaceAll(username, "`", "``"), password)
	case models.AppOracleDB:
		return "ALTER USER " + quotedIdentifier(username) + ` IDENTIFIED BY "` + password + `"`
	default:
		return "ALTER USER " + quotedIdentifier(username) + " WITH PASSWORD '" + password + "';"
	}
}

// quotedIdentifier is an ANSI SQL quoted identifier, as knex writes `??` for Postgres and Oracle.
func quotedIdentifier(name string) string {
	return `"` + strings.ReplaceAll(name, `"`, `""`) + `"`
}

// TransitionToPlatform replaces a SQL connection's password with one only Infisical knows. save
// stores the connection with the new credentials and runs inside the database transaction that
// changes the password, so a failed save leaves the old password in place.
func (l *Lookups) TransitionToPlatform(ctx context.Context, app models.App, validated []byte, save func(ctx context.Context, credentials []byte) error) error {
	switch app {
	case models.AppPostgres, models.AppMsSql, models.AppMySql, models.AppOracleDB:
	default:
		return errutil.BadRequest("%s Connections do not support platform managed credentials.", app.Name())
	}
	if l.deps.Dial == nil {
		return errutil.NotImplemented("The app connection egress dialer is not available").WithShownMessage()
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(validated, &fields); err != nil {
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
	newPassword := nanoid.AlphaNumeric(32)
	fields["password"], err = json.Marshal(newPassword)
	if err != nil {
		return errutil.InternalServer("Failed to encode app connection credentials").WithErr(err)
	}
	updated, err := json.Marshal(fields)
	if err != nil {
		return errutil.InternalServer("Failed to encode app connection credentials").WithErr(err)
	}

	err = l.withSQLTransaction(ctx, app, c, tlsConfig, database, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx, alterLoginStatement(app, roleUsername(c.username, c.host), newPassword)); err != nil {
			return err
		}
		return save(ctx, updated)
	})
	if err == nil {
		return nil
	}
	var refusal *errutil.Error
	if errors.As(err, &refusal) {
		return err
	}
	message := err.Error()
	if blocked := egressMessage(err); blocked != "" {
		message = blocked
	}
	return errutil.BadRequest("%s", strings.ReplaceAll(message, newPassword, "********************"))
}

func (l *Lookups) withSQLTransaction(ctx context.Context, app models.App, c *protocolCredentials, tlsConfig *tls.Config, database string, work func(*sql.Tx) error) error {
	db, err := l.openSQL(app, c, tlsConfig, database)
	if err != nil {
		return err
	}
	defer closeQuietly(db)
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	if err := work(tx); err != nil {
		tx.Rollback() //nolint:errcheck // the work error is what the caller needs
		return err
	}
	return tx.Commit()
}
