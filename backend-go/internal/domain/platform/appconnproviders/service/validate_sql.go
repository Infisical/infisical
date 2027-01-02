package service

import (
	"context"
	"crypto/tls"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/go-sql-driver/mysql"
	"github.com/jackc/pgx/v5/stdlib"
	mssql "github.com/microsoft/go-mssqldb"
	"github.com/microsoft/go-mssqldb/msdsn"
	goora "github.com/sijms/go-ora/v2"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/platform/errutil"
)

// The timeout the TS SQL and MongoDB clients give a connection attempt.
const sqlConnectTimeout = 10 * time.Second

type dialFunc func(ctx context.Context, network, address string) (net.Conn, error)

func (d dialFunc) DialContext(ctx context.Context, network, address string) (net.Conn, error) {
	return d(ctx, network, address)
}

// closeQuietly closes a probe connection whose close error changes nothing.
func closeQuietly(c io.Closer) { c.Close() } //nolint:errcheck // a probe connection has nothing to flush

// msSQLDialer is a mssql.HostDialer, so the driver hands the host name to the egress dialer instead
// of resolving it with the system resolver first.
type msSQLDialer struct {
	dial dialFunc
	host string
}

func (d msSQLDialer) DialContext(ctx context.Context, network, address string) (net.Conn, error) {
	return d.dial(ctx, network, address)
}

func (d msSQLDialer) HostName() string { return d.host }

// validateSQL opens one connection with the app's driver and runs the same probe query as the TS
// SqlClient. TLS follows the connection's ssl fields; tlsConfig is nil when SSL is off.
func (l *Lookups) validateSQL(ctx context.Context, app models.App, c *protocolCredentials, tlsConfig *tls.Config, fields map[string]json.RawMessage) error {
	database, err := requiredCredential(fields, "database", "Database")
	if err != nil {
		return err
	}
	c.out["database"] = database
	db, err := l.openSQL(app, c, tlsConfig, database)
	if err != nil {
		return err
	}
	defer closeQuietly(db)
	var one int
	return db.QueryRowContext(ctx, sqlProbeQuery(app)).Scan(&one)
}

func sqlProbeQuery(app models.App) string {
	if app == models.AppOracleDB {
		return "SELECT 1 FROM DUAL"
	}
	return "Select 1"
}

// openSQL returns a single-connection pool for the connection's database, dialing through the
// egress policy.
func (l *Lookups) openSQL(app models.App, c *protocolCredentials, tlsConfig *tls.Config, database string) (*sql.DB, error) {
	var db *sql.DB
	switch app {
	case models.AppPostgres:
		cfg, err := l.postgresConfig(c, tlsConfig, database)
		if err != nil {
			return nil, err
		}
		db = stdlib.OpenDB(*cfg)
	case models.AppMySql:
		cfg := mysql.NewConfig()
		cfg.User, cfg.Passwd, cfg.DBName = c.username, c.password, database
		cfg.Net, cfg.Addr = "tcp", c.address()
		cfg.Timeout = sqlConnectTimeout
		cfg.DialFunc = l.deps.Dial
		cfg.TLS = tlsConfig
		connector, err := mysql.NewConnector(cfg)
		if err != nil {
			return nil, err
		}
		db = sql.OpenDB(connector)
	case models.AppMsSql:
		cfg, err := msSQLConfig(c, database, tlsConfig)
		if err != nil {
			return nil, err
		}
		connector := mssql.NewConnectorConfig(cfg)
		connector.Dialer = msSQLDialer{dial: l.deps.Dial, host: c.host}
		db = sql.OpenDB(connector)
	case models.AppOracleDB:
		urlOptions := map[string]string{"CONNECTION TIMEOUT": strconv.Itoa(int(sqlConnectTimeout.Seconds()))}
		if tlsConfig != nil {
			urlOptions["SSL"] = "enable"
			urlOptions["SSL VERIFY"] = strconv.FormatBool(!tlsConfig.InsecureSkipVerify)
		}
		connector, ok := goora.NewConnector(goora.BuildUrl(c.host, c.port, database, c.username, c.password, urlOptions)).(*goora.OracleConnector)
		if !ok {
			return nil, errors.New("unexpected go-ora connector type")
		}
		connector.Dialer(dialFunc(l.deps.Dial))
		if tlsConfig != nil {
			connector.WithTLSConfig(tlsConfig)
		}
		db = sql.OpenDB(connector)
	default:
		return nil, fmt.Errorf("unhandled SQL connection %s", app)
	}
	db.SetMaxOpenConns(1)
	return db, nil
}

// msSQLConfig mirrors tedious: encrypt only when SSL is on, trusting the server certificate when
// the connection turned verification off.
func msSQLConfig(c *protocolCredentials, database string, tlsConfig *tls.Config) (msdsn.Config, error) {
	query := url.Values{"database": {database}, "dial timeout": {strconv.Itoa(int(sqlConnectTimeout.Seconds()))}}
	if tlsConfig == nil {
		// Only the login packet is encrypted then, and like ODBC and tedious the certificate is not checked.
		query.Set("encrypt", "false")
		query.Set("TrustServerCertificate", "true")
	} else {
		query.Set("encrypt", "true")
		query.Set("TrustServerCertificate", strconv.FormatBool(tlsConfig.InsecureSkipVerify))
	}
	dsn := url.URL{Scheme: "sqlserver", User: url.UserPassword(c.username, c.password), Host: c.address(), RawQuery: query.Encode()}
	cfg, err := msdsn.Parse(dsn.String())
	if err != nil {
		return cfg, err
	}
	if tlsConfig != nil && tlsConfig.RootCAs != nil && cfg.TLSConfig != nil {
		cfg.TLSConfig.RootCAs = tlsConfig.RootCAs
	}
	return cfg, nil
}

var mongoSchemes = []string{"mongodb+srv://", "mongodb://"}

// validateMongoCredentials checks the fields the TS MongoDB credential schema checks, then pings the database.
func (l *Lookups) validateMongoCredentials(ctx context.Context, method string, fields map[string]json.RawMessage) ([]byte, error) {
	if method != "username-and-password" {
		return nil, invalidMethod("username-and-password")
	}
	out := map[string]any{}
	text := func(key string, trim bool) (string, error) {
		var value *string
		if err := json.Unmarshal(fields[key], &value); err != nil || value == nil {
			return "", errutil.Invalid("Required", "credentials", key)
		}
		v := *value
		if trim {
			v = strings.TrimSpace(v)
		}
		if v == "" {
			return "", errutil.Invalid("String must contain at least 1 character(s)", "credentials", key)
		}
		out[key] = v
		return v, nil
	}
	host, err := text("host", false)
	if err != nil {
		return nil, err
	}
	host = strings.ToLower(host)
	out["host"] = host
	port, err := coercedNumber(fields["port"])
	if err != nil {
		return nil, err
	}
	out["port"] = port
	username, err := text("username", false)
	if err != nil {
		return nil, err
	}
	password, err := text("password", false)
	if err != nil {
		return nil, err
	}
	database, err := text("database", true)
	if err != nil {
		return nil, err
	}
	var reject, enabled *bool
	if json.Unmarshal(fields["tlsRejectUnauthorized"], &reject) != nil || reject == nil {
		return nil, errutil.Invalid("Required", "credentials", "tlsRejectUnauthorized")
	}
	if json.Unmarshal(fields["tlsEnabled"], &enabled) != nil || enabled == nil {
		return nil, errutil.Invalid("Required", "credentials", "tlsEnabled")
	}
	out["tlsRejectUnauthorized"], out["tlsEnabled"] = *reject, *enabled
	var certificate string
	if raw := fields["tlsCertificate"]; raw != nil {
		if json.Unmarshal(raw, &certificate) != nil {
			return nil, errutil.Invalid("Expected string", "credentials", "tlsCertificate")
		}
		if certificate = strings.TrimSpace(certificate); certificate != "" {
			out["tlsCertificate"] = certificate
		}
	}
	if l.deps.Dial == nil {
		return nil, errutil.NotImplemented("The app connection egress dialer is not available").WithShownMessage()
	}

	opts, err := l.mongoClientOptions(mongoServer{
		host: host, port: port, username: username, password: password, database: database,
		tlsEnabled: *enabled, tlsRejectUnauthorized: *reject, tlsCertificate: certificate,
	})
	if err != nil {
		return nil, err
	}
	if err := pingMongo(ctx, opts, database); err != nil {
		var refusal *errutil.Error
		if errors.As(err, &refusal) {
			return nil, err
		}
		message := err.Error()
		if blocked := egressMessage(err); blocked != "" {
			message = blocked
		}
		return nil, errutil.BadRequest("Unable to validate connection: %s", message)
	}
	return json.Marshal(out)
}

type mongoServer struct {
	host, username, password, database string
	port                               float64
	tlsEnabled, tlsRejectUnauthorized  bool
	tlsCertificate                     string
}

// mongoClientOptions dials through the egress policy. A connection without a port, or a host given as
// mongodb+srv://, uses an SRV lookup.
func (l *Lookups) mongoClientOptions(c mongoServer) (*options.ClientOptions, error) {
	host := c.host
	isSRV := strings.HasPrefix(host, mongoSchemes[0])
	for _, scheme := range mongoSchemes {
		host = strings.TrimPrefix(host, scheme)
	}
	isSRV = isSRV || c.port == 0
	uri := "mongodb+srv://" + host
	if !isSRV {
		uri = "mongodb://" + net.JoinHostPort(host, strconv.FormatFloat(c.port, 'f', -1, 64))
	}
	credential := options.Credential{Username: c.username, Password: c.password}
	if !isSRV {
		credential.AuthSource = c.database
	}
	opts := options.Client().ApplyURI(uri).
		SetAuth(credential).
		SetDirect(!isSRV).
		SetDialer(dialFunc(l.deps.Dial)).
		SetConnectTimeout(sqlConnectTimeout).
		SetServerSelectionTimeout(sqlConnectTimeout).
		SetTimeout(sqlConnectTimeout)
	if c.tlsEnabled {
		reject := c.tlsRejectUnauthorized
		tlsConfig, err := customTLS(c.tlsCertificate, &reject)
		if err != nil {
			return nil, err
		}
		if tlsConfig == nil {
			tlsConfig = &tls.Config{MinVersion: tls.VersionTLS12}
		}
		opts.SetTLSConfig(tlsConfig)
	}
	return opts, nil
}

func pingMongo(ctx context.Context, opts *options.ClientOptions, database string) error {
	client, err := mongo.Connect(opts)
	if err != nil {
		return err
	}
	defer client.Disconnect(context.WithoutCancel(ctx)) //nolint:errcheck // nothing to do about a failed disconnect
	return client.Database(database).RunCommand(ctx, bson.D{{Key: "ping", Value: 1}}).Err()
}

// coercedNumber is z.coerce.number(): a JSON number or a numeric string.
func coercedNumber(raw json.RawMessage) (float64, error) {
	var number float64
	if json.Unmarshal(raw, &number) == nil && raw != nil {
		return number, nil
	}
	var text string
	if json.Unmarshal(raw, &text) == nil {
		if strings.TrimSpace(text) == "" {
			return 0, nil
		}
		if parsed, err := strconv.ParseFloat(strings.TrimSpace(text), 64); err == nil {
			return parsed, nil
		}
	}
	if string(raw) == "null" {
		return 0, nil
	}
	return 0, errutil.Invalid("Expected number, received nan", "credentials", "port")
}
