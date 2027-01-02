package providers

import (
	"context"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"database/sql"
	"errors"
	"fmt"
	"math/big"
	"net"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/go-sql-driver/mysql"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/stdlib"
	mssql "github.com/microsoft/go-mssqldb"
	"github.com/microsoft/go-mssqldb/msdsn"
	goora "github.com/sijms/go-ora/v2"

	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/template"
)

// DialFunc opens a connection to a user-configured host; the composition root passes an egress policy's.
type DialFunc func(ctx context.Context, network, address string) (net.Conn, error)

func (d DialFunc) DialContext(ctx context.Context, network, address string) (net.Conn, error) {
	return d(ctx, network, address)
}

const sqlConnectTimeout = 10 * time.Second

// SQLClient is the database engine of a sql-database dynamic secret.
type SQLClient string

const (
	SQLPostgres SQLClient = "postgres"
	SQLMySQL    SQLClient = "mysql2"
	SQLOracle   SQLClient = "oracledb"
	SQLMsSQL    SQLClient = "mssql"
	SQLSapAse   SQLClient = "sap-ase"
	SQLVertica  SQLClient = "vertica"
)

// SQLDatabase issues database users by running the configured creation, renewal and revocation statements.
type SQLDatabase struct {
	Dial DialFunc
}

type passwordRequirements struct {
	Length         int
	Lowercase      int
	Uppercase      int
	Digits         int
	Symbols        int
	AllowedSymbols string
}

var defaultPasswordRequirements = passwordRequirements{Length: 48, Lowercase: 1, Uppercase: 1, Digits: 1, AllowedSymbols: "-_.~!*"}

type sqlInputs struct {
	client                SQLClient
	host                  string
	port                  int
	database              string
	username              string
	password              string
	passwords             *passwordRequirements
	creationStatement     string
	revocationStatement   string
	renewStatement        string
	ca                    string
	sslEnabled            *bool
	sslRejectUnauthorized bool
}

func parseSQLInputs(in Inputs) (*sqlInputs, error) {
	p := &sqlInputs{
		client:                SQLClient(str(in, "client")),
		host:                  strings.ToLower(strings.TrimSpace(str(in, "host"))),
		database:              strings.TrimSpace(str(in, "database")),
		username:              strings.TrimSpace(str(in, "username")),
		password:              strings.TrimSpace(str(in, "password")),
		creationStatement:     strings.TrimSpace(str(in, "creationStatement")),
		revocationStatement:   strings.TrimSpace(str(in, "revocationStatement")),
		renewStatement:        strings.TrimSpace(str(in, "renewStatement")),
		ca:                    str(in, "ca"),
		sslRejectUnauthorized: boolean(in, "sslRejectUnauthorized", true),
	}
	switch p.client {
	case SQLPostgres, SQLMySQL, SQLOracle, SQLMsSQL:
	case SQLSapAse, SQLVertica:
		return nil, errutil.BadRequest("SQL client %s is not supported in this version", p.client)
	default:
		return nil, errutil.Invalid("Invalid enum value. Expected 'postgres' | 'mysql2' | 'oracledb' | 'mssql' | 'sap-ase' | 'vertica'", "client")
	}
	for _, key := range []string{"host", "database", "username", "password", "creationStatement", "revocationStatement"} {
		if _, ok := in[key].(string); !ok {
			return nil, errutil.Invalid("Required", key)
		}
	}
	port, ok := num(in, "port")
	if !ok {
		return nil, errutil.Invalid("Required", "port")
	}
	p.port = int(port)
	if v, ok := in["sslEnabled"].(bool); ok {
		p.sslEnabled = &v
	}
	if raw, ok := in["passwordRequirements"].(map[string]any); ok {
		req, err := parsePasswordRequirements(raw)
		if err != nil {
			return nil, err
		}
		p.passwords = req
	}
	return p, nil
}

func parsePasswordRequirements(raw map[string]any) (*passwordRequirements, error) {
	length, _ := num(raw, "length")
	if length < 1 || length > 250 {
		return nil, errutil.Invalid("Number must be between 1 and 250", "passwordRequirements", "length")
	}
	required, _ := raw["required"].(map[string]any)
	count := func(key string) int { v, _ := num(required, key); return int(v) }
	req := &passwordRequirements{
		Length: int(length), Lowercase: count("lowercase"), Uppercase: count("uppercase"),
		Digits: count("digits"), Symbols: count("symbols"), AllowedSymbols: str(raw, "allowedSymbols"),
	}
	total := req.Lowercase + req.Uppercase + req.Digits + req.Symbols
	if req.Lowercase < 0 || req.Uppercase < 0 || req.Digits < 0 || req.Symbols < 0 {
		return nil, errutil.Invalid("Number must be greater than or equal to 0", "passwordRequirements", "required")
	}
	if total > 250 {
		return nil, errutil.Invalid("Sum of required characters cannot exceed 250", "passwordRequirements", "required")
	}
	if total > req.Length {
		return nil, errutil.Invalid("Sum of required characters cannot exceed the total length", "passwordRequirements")
	}
	return req, nil
}

// generatePassword draws the required characters of each class, fills up to the length from the classes
// that are required, then shuffles.
func generatePassword(req passwordRequirements) (string, error) {
	symbols := req.AllowedSymbols
	if symbols == "" {
		symbols = "-_.~!*"
	}
	classes := []struct {
		chars    string
		required int
	}{
		{"abcdefghijklmnopqrstuvwxyz", req.Lowercase},
		{"ABCDEFGHIJKLMNOPQRSTUVWXYZ", req.Uppercase},
		{"0123456789", req.Digits},
		{symbols, req.Symbols},
	}
	var parts []byte
	var allowed strings.Builder
	total := 0
	for _, c := range classes {
		if c.required > 0 {
			parts = append(parts, randomString(c.chars, c.required)...)
			allowed.WriteString(c.chars)
			total += c.required
		}
	}
	if remaining := req.Length - total; remaining > 0 {
		if allowed.Len() == 0 {
			return "", errors.New("Failed to generate password: no character class is required") //nolint:staticcheck // mirrors the TS message
		}
		parts = append(parts, randomString(allowed.String(), remaining)...)
	}
	for i := len(parts) - 1; i > 0; i-- {
		j, err := rand.Int(rand.Reader, big.NewInt(int64(i+1)))
		if err != nil {
			return "", err
		}
		parts[i], parts[j.Int64()] = parts[j.Int64()], parts[i]
	}
	return string(parts), nil
}

func (SQLDatabase) ValidateInputs(_ context.Context, in Inputs, _ ValidateMeta) (Inputs, error) {
	p, err := parseSQLInputs(in)
	if err != nil {
		return nil, err
	}
	if err := template.Validate("SQL creation", p.creationStatement, template.ValidateOptions{AllowedExpressions: allow("username", "password", "expiration", "database")}); err != nil {
		return nil, errutil.BadRequest("%s", err.Error())
	}
	if p.renewStatement != "" {
		if err := template.Validate("SQL renew", p.renewStatement, template.ValidateOptions{AllowedExpressions: allow("username", "expiration", "database")}); err != nil {
			return nil, errutil.BadRequest("%s", err.Error())
		}
	}
	if err := template.Validate("SQL revoke", p.revocationStatement, template.ValidateOptions{AllowedExpressions: allow("username", "database")}); err != nil {
		return nil, errutil.BadRequest("%s", err.Error())
	}
	out := Inputs{}
	for k, v := range in {
		out[k] = v
	}
	for k, v := range map[string]any{
		"host": p.host, "database": p.database, "username": p.username, "password": p.password,
		"creationStatement": p.creationStatement, "revocationStatement": p.revocationStatement,
		"sslRejectUnauthorized": p.sslRejectUnauthorized,
	} {
		out[k] = v
	}
	if _, ok := in["renewStatement"]; ok {
		out["renewStatement"] = p.renewStatement
	}
	return out, nil
}

func allow(names ...string) func(string) bool {
	return func(expr string) bool {
		for _, n := range names {
			if n == expr {
				return true
			}
		}
		return false
	}
}

func (s SQLDatabase) ValidateConnection(ctx context.Context, in Inputs, _ string) error {
	p, err := parseSQLInputs(in)
	if err != nil {
		return err
	}
	db, err := s.open(p)
	if err != nil {
		return connectFailed(err, p.username)
	}
	defer db.Close() //nolint:errcheck // nothing to flush on a probe
	probe := "SELECT 1"
	if p.client == SQLOracle {
		probe = "SELECT 1 FROM DUAL"
	}
	if _, err := db.ExecContext(ctx, probe); err != nil {
		return connectFailed(err, p.username)
	}
	return nil
}

func (s SQLDatabase) Create(ctx context.Context, req CreateRequest) (*Issued, error) {
	p, err := parseSQLInputs(req.Inputs)
	if err != nil {
		return nil, err
	}
	username, err := generateUsername(req, usernameOptions{Uppercase: p.client == SQLOracle})
	if err != nil {
		return nil, err
	}
	requirements := defaultPasswordRequirements
	if p.client == SQLOracle {
		requirements.Length = 30
	}
	if p.passwords != nil {
		requirements = *p.passwords
	}
	var password string
	if req.PasswordConstraints != nil {
		password, err = generatePasswordWithConstraints(*req.PasswordConstraints)
	} else {
		password, err = generatePassword(requirements)
	}
	if err != nil {
		return nil, err
	}
	statement, err := template.Render(p.creationStatement, map[string]any{
		"username": username, "password": password, "expiration": isoTime(req.ExpireAt), "database": p.database,
	}, template.Options{NoEscape: true})
	if err == nil {
		err = s.runStatements(ctx, p, statement)
	}
	if err != nil {
		return nil, createFailed(err, username, password, p.database)
	}
	return &Issued{EntityID: username, Data: map[string]any{"DB_USERNAME": username, "DB_PASSWORD": password}}, nil
}

func (s SQLDatabase) Revoke(ctx context.Context, req RevokeRequest) (string, error) {
	p, err := parseSQLInputs(req.Inputs)
	if err != nil {
		return "", err
	}
	statement, err := template.Render(p.revocationStatement, map[string]any{"username": req.EntityID, "database": p.database}, template.Options{NoEscape: true})
	if err == nil {
		err = s.runStatements(ctx, p, statement)
	}
	if err != nil {
		return "", revokeFailed(err, req.EntityID, p.database)
	}
	return req.EntityID, nil
}

func (s SQLDatabase) Renew(ctx context.Context, in Inputs, entityID string, expireAt time.Time, _ string) (string, error) {
	p, err := parseSQLInputs(in)
	if err != nil {
		return "", err
	}
	if p.renewStatement == "" {
		return entityID, nil
	}
	statement, err := template.Render(p.renewStatement, map[string]any{
		"username": entityID, "expiration": isoTime(expireAt), "database": p.database,
	}, template.Options{NoEscape: true})
	if err == nil {
		err = s.runStatements(ctx, p, statement)
	}
	if err != nil {
		return "", renewFailed(err, p.database)
	}
	return entityID, nil
}

func (SQLDatabase) PersistedLeaseFields() []string { return nil }

// isoTime formats like JavaScript's Date.toISOString.
func isoTime(t time.Time) string { return t.UTC().Format("2006-01-02T15:04:05.000Z") }

// runStatements runs each ";"-separated statement in one transaction, like the TS knex transaction.
func (s SQLDatabase) runStatements(ctx context.Context, p *sqlInputs, statements string) error {
	db, err := s.open(p)
	if err != nil {
		return err
	}
	defer db.Close() //nolint:errcheck // the transaction already committed or rolled back
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	for _, query := range strings.Split(statements, ";") {
		if query == "" {
			continue
		}
		if _, err := tx.ExecContext(ctx, query); err != nil {
			_ = tx.Rollback()
			return err
		}
	}
	return tx.Commit()
}

func (p *sqlInputs) tlsConfig() (*tls.Config, error) {
	if p.ca == "" {
		return nil, nil
	}
	pool, err := caPool(p.ca)
	if err != nil {
		return nil, err
	}
	return &tls.Config{
		RootCAs:            pool,
		ServerName:         p.host,
		InsecureSkipVerify: !p.sslRejectUnauthorized, //nolint:gosec // the dynamic secret turned verification off
		MinVersion:         tls.VersionTLS12,
	}, nil
}

func (s SQLDatabase) open(p *sqlInputs) (*sql.DB, error) {
	tlsConfig, err := p.tlsConfig()
	if err != nil {
		return nil, err
	}
	address := net.JoinHostPort(p.host, strconv.Itoa(p.port))
	var db *sql.DB
	switch p.client {
	case SQLPostgres:
		dsn := url.URL{Scheme: "postgres", User: url.UserPassword(p.username, p.password), Host: address, Path: "/" + p.database,
			RawQuery: url.Values{"sslmode": {"disable"}, "connect_timeout": {strconv.Itoa(int(sqlConnectTimeout.Seconds()))}}.Encode()}
		cfg, err := pgx.ParseConfig(dsn.String())
		if err != nil {
			return nil, err
		}
		cfg.TLSConfig = tlsConfig
		cfg.Fallbacks = nil
		cfg.DialFunc = pgxDial(s.Dial)
		// The egress dialer resolves the host and checks the address it connects to.
		cfg.LookupFunc = func(_ context.Context, host string) ([]string, error) { return []string{host}, nil }
		cfg.DefaultQueryExecMode = pgx.QueryExecModeSimpleProtocol
		db = stdlib.OpenDB(*cfg)
	case SQLMySQL:
		cfg := mysql.NewConfig()
		cfg.User, cfg.Passwd, cfg.DBName = p.username, p.password, p.database
		cfg.Net, cfg.Addr = "tcp", address
		cfg.Timeout = sqlConnectTimeout
		cfg.DialFunc = s.Dial
		cfg.TLS = tlsConfig
		connector, err := mysql.NewConnector(cfg)
		if err != nil {
			return nil, err
		}
		db = sql.OpenDB(connector)
	case SQLMsSQL:
		query := url.Values{"database": {p.database}, "dial timeout": {strconv.Itoa(int(sqlConnectTimeout.Seconds()))}}
		// tedious encrypts unless sslEnabled is false, and trusts the server certificate when verification is off.
		encrypt := p.sslEnabled == nil || *p.sslEnabled
		query.Set("encrypt", strconv.FormatBool(encrypt))
		query.Set("TrustServerCertificate", strconv.FormatBool(!p.sslRejectUnauthorized))
		dsn := url.URL{Scheme: "sqlserver", User: url.UserPassword(p.username, p.password), Host: address, RawQuery: query.Encode()}
		cfg, err := msdsn.Parse(dsn.String())
		if err != nil {
			return nil, err
		}
		if tlsConfig != nil && cfg.TLSConfig != nil {
			cfg.TLSConfig.RootCAs = tlsConfig.RootCAs
		}
		connector := mssql.NewConnectorConfig(cfg)
		connector.Dialer = msSQLDialer{dial: s.Dial, host: p.host}
		db = sql.OpenDB(connector)
	case SQLOracle:
		options := map[string]string{"CONNECTION TIMEOUT": strconv.Itoa(int(sqlConnectTimeout.Seconds()))}
		if tlsConfig != nil {
			options["SSL"] = "enable"
			options["SSL VERIFY"] = strconv.FormatBool(p.sslRejectUnauthorized)
		}
		connector, ok := goora.NewConnector(goora.BuildUrl(p.host, p.port, p.database, p.username, p.password, options)).(*goora.OracleConnector)
		if !ok {
			return nil, errors.New("unexpected go-ora connector type")
		}
		connector.Dialer(s.Dial)
		if tlsConfig != nil {
			connector.WithTLSConfig(tlsConfig)
		}
		db = sql.OpenDB(connector)
	default:
		return nil, fmt.Errorf("unsupported SQL client %s", p.client)
	}
	db.SetMaxOpenConns(1)
	return db, nil
}

func caPool(ca string) (*x509.CertPool, error) {
	pool := x509.NewCertPool()
	if !pool.AppendCertsFromPEM([]byte(ca)) {
		return nil, errors.New("invalid CA certificate")
	}
	return pool, nil
}

func pgxDial(dial DialFunc) func(ctx context.Context, network, address string) (net.Conn, error) {
	return func(ctx context.Context, network, address string) (net.Conn, error) {
		return dial(ctx, network, address)
	}
}

// msSQLDialer is a mssql.HostDialer, so the driver hands the host name to the egress dialer unresolved.
type msSQLDialer struct {
	dial DialFunc
	host string
}

func (d msSQLDialer) DialContext(ctx context.Context, network, address string) (net.Conn, error) {
	return d.dial(ctx, network, address)
}

func (d msSQLDialer) HostName() string { return d.host }
