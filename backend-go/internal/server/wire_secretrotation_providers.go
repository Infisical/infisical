package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"

	"github.com/redis/go-redis/v9"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"

	appconnmodels "github.com/infisical/api/internal/domain/platform/appconnection/models"
	appconnservice "github.com/infisical/api/internal/domain/platform/appconnection/service"
	providersmodels "github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	providersservice "github.com/infisical/api/internal/domain/platform/appconnproviders/service"
	rotationmodels "github.com/infisical/api/internal/domain/secretsmanager/secretrotation/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretrotation/providers/mongocredentials"
	"github.com/infisical/api/internal/domain/secretsmanager/secretrotation/providers/rediscredentials"
	"github.com/infisical/api/internal/domain/secretsmanager/secretrotation/providers/sqlcredentials"
	rotationservice "github.com/infisical/api/internal/domain/secretsmanager/secretrotation/service"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// rotationProvider is one rotation type's client, built for one rotation.
type rotationProvider interface {
	Issue(ctx context.Context) (json.RawMessage, error)
	Rotate(ctx context.Context, inactive json.RawMessage) (json.RawMessage, error)
	Revoke(ctx context.Context, credentials []json.RawMessage) error
	Check(ctx context.Context, active json.RawMessage) error
}

type rotationProviders struct{ w *Wiring }

func rotationProviderUnsupported(t rotationmodels.Type) error {
	return errutil.NotImplemented("%s Rotation is not supported in this version", t.Name())
}

func (p rotationProviders) provider(ctx context.Context, t *rotationservice.Target) (rotationProvider, error) {
	switch t.Type {
	case rotationmodels.TypePostgresCredentials, rotationmodels.TypeMySQLCredentials,
		rotationmodels.TypeMsSQLCredentials, rotationmodels.TypeOracleDBCredentials:
		return p.sql(ctx, t)
	case rotationmodels.TypeRedisCredentials:
		_, credentials, err := p.connection(ctx, t)
		if err != nil {
			return nil, err
		}
		return rediscredentials.New(&rotationRedisServer{lookups: p.lookups(), credentials: credentials}, t.Parameters)
	case rotationmodels.TypeMongoDBCredentials:
		_, credentials, err := p.connection(ctx, t)
		if err != nil {
			return nil, err
		}
		return mongocredentials.New(&rotationMongoServer{lookups: p.lookups(), credentials: credentials}, t.Parameters, t.ActiveIndex)
	default:
		return nil, rotationProviderUnsupported(t.Type)
	}
}

func (p rotationProviders) lookups() *providersservice.Lookups {
	return Resolve[*providersservice.Lookups](p.w, AppConnectionLookups)
}

// connection reveals the rotation's app connection and its credentials as stored JSON.
func (p rotationProviders) connection(ctx context.Context, t *rotationservice.Target) (*appconnmodels.Revealed, []byte, error) {
	connection, err := Resolve[*appconnservice.Service](p.w, AppConnections).Reveal(ctx, t.ConnectionID, pgtx.Primary)
	if err != nil {
		return nil, nil, err
	}
	if connection == nil {
		return nil, nil, errutil.NotFound("Could not find App Connection with ID %s", t.ConnectionID)
	}
	// TODO(port): gateway — tunnel rotations through the connection's gateway.
	if connection.GatewayID != nil || connection.GatewayPoolID != nil {
		return nil, nil, errutil.NotImplemented("Rotating credentials through a gateway is not supported in this version").WithShownMessage()
	}
	credentials, err := json.Marshal(connection.Credentials)
	if err != nil {
		return nil, nil, errutil.InternalServer("Failed to read app connection credentials").WithErr(err)
	}
	return connection, credentials, nil
}

func (p rotationProviders) sql(ctx context.Context, t *rotationservice.Target) (*sqlcredentials.Provider, error) {
	connection, credentials, err := p.connection(ctx, t)
	if err != nil {
		return nil, err
	}
	app := providersmodels.App(t.Type.ConnectionApp())
	runner := &rotationSQLRunner{
		lookups: p.lookups(), app: app, credentials: credentials,
		server: sqlcredentials.Server{
			Host: connection.Credentials.String("host"), Username: connection.Credentials.String("username"),
			Database: connection.Credentials.String("database"),
		},
	}
	return sqlcredentials.New(runner, t.Parameters, app == providersmodels.AppOracleDB, t.ActiveIndex)
}

func (p rotationProviders) Issue(ctx context.Context, t *rotationservice.Target, _ json.RawMessage) (json.RawMessage, error) {
	provider, err := p.provider(ctx, t)
	if err != nil {
		return nil, err
	}
	return provider.Issue(ctx)
}

func (p rotationProviders) Rotate(ctx context.Context, t *rotationservice.Target, _, inactive json.RawMessage) (json.RawMessage, error) {
	provider, err := p.provider(ctx, t)
	if err != nil {
		return nil, err
	}
	return provider.Rotate(ctx, inactive)
}

func (p rotationProviders) Revoke(ctx context.Context, t *rotationservice.Target, credentials []json.RawMessage) error {
	provider, err := p.provider(ctx, t)
	if err != nil {
		return err
	}
	return provider.Revoke(ctx, credentials)
}

func (p rotationProviders) Check(ctx context.Context, t *rotationservice.Target, active json.RawMessage) error {
	provider, err := p.provider(ctx, t)
	if err != nil {
		return err
	}
	return provider.Check(ctx, active)
}

// SecretsPayload maps generated credentials onto the rotation's secrets. Every username and password
// rotation stores its credential as {username, password}.
func (p rotationProviders) SecretsPayload(t *rotationservice.Target, credentials json.RawMessage) ([]rotationservice.SecretValue, error) {
	switch t.Type {
	case rotationmodels.TypePostgresCredentials, rotationmodels.TypeMySQLCredentials,
		rotationmodels.TypeMsSQLCredentials, rotationmodels.TypeOracleDBCredentials,
		rotationmodels.TypeRedisCredentials, rotationmodels.TypeMongoDBCredentials:
	default:
		return nil, rotationProviderUnsupported(t.Type)
	}
	values, err := sqlcredentials.SecretsPayload(t.SecretsMapping, credentials)
	if err != nil {
		return nil, err
	}
	out := make([]rotationservice.SecretValue, len(values))
	for i, v := range values {
		out[i] = rotationservice.SecretValue{Key: v.Key, Value: v.Value}
	}
	return out, nil
}

// rotationEgressError shows a blocked outbound connection with the message the TS backend sends.
func rotationEgressError(err error) error {
	if blocked := providersservice.EgressMessage(err); err != nil && blocked != "" {
		return errors.New(blocked)
	}
	return err
}

type rotationSQLRunner struct {
	lookups     *providersservice.Lookups
	app         providersmodels.App
	credentials []byte
	server      sqlcredentials.Server
}

func (r *rotationSQLRunner) Server() sqlcredentials.Server { return r.server }

func (r *rotationSQLRunner) Run(ctx context.Context, login *sqlcredentials.Credential, work func(context.Context, *sql.Tx) error) error {
	var as *providersservice.SQLLogin
	if login != nil {
		as = &providersservice.SQLLogin{Username: login.Username, Password: login.Password}
	}
	return rotationEgressError(r.lookups.RunSQL(ctx, r.app, r.credentials, as, func(ctx context.Context, tx *sql.Tx, _ providersservice.SQLServer) error {
		return work(ctx, tx)
	}))
}

func (r *rotationSQLRunner) AlterLogin(username, password string) string {
	return providersservice.AlterLoginStatement(r.app, username, password)
}

func (r *rotationSQLRunner) RoleUsername(username string) string {
	return providersservice.RoleUsername(username, r.server.Host)
}

func (r *rotationSQLRunner) PingStatement() string {
	if r.app == providersmodels.AppOracleDB {
		return "SELECT 1 FROM DUAL"
	}
	return "Select 1"
}

type rotationRedisServer struct {
	lookups     *providersservice.Lookups
	credentials []byte
}

func (s *rotationRedisServer) Command(ctx context.Context, args ...string) error {
	return rotationEgressError(s.lookups.RunRedis(ctx, s.credentials, nil, func(ctx context.Context, client *redis.Client) error {
		command := make([]any, len(args))
		for i, a := range args {
			command[i] = a
		}
		return client.Do(ctx, command...).Err()
	}))
}

func (s *rotationRedisServer) Ping(ctx context.Context, c rediscredentials.Credential) error {
	login := &providersservice.SQLLogin{Username: c.Username, Password: c.Password}
	return rotationEgressError(s.lookups.RunRedis(ctx, s.credentials, login, func(ctx context.Context, client *redis.Client) error {
		return client.Ping(ctx).Err()
	}))
}

type rotationMongoServer struct {
	lookups     *providersservice.Lookups
	credentials []byte
}

func (s *rotationMongoServer) UpdatePasswords(ctx context.Context, set []mongocredentials.Credential) error {
	return rotationEgressError(s.lookups.RunMongo(ctx, s.credentials, nil, func(ctx context.Context, db *mongo.Database) error {
		for _, c := range set {
			if err := db.RunCommand(ctx, bson.D{{Key: "updateUser", Value: c.Username}, {Key: "pwd", Value: c.Password}}).Err(); err != nil {
				return err
			}
		}
		return nil
	}))
}

func (s *rotationMongoServer) Ping(ctx context.Context, c mongocredentials.Credential) error {
	login := &providersservice.SQLLogin{Username: c.Username, Password: c.Password}
	return rotationEgressError(s.lookups.RunMongo(ctx, s.credentials, login, func(context.Context, *mongo.Database) error { return nil }))
}
