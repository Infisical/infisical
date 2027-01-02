package pg

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"fmt"
	"math/rand/v2"
	"net/url"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/infisical/api/internal/platform/config"
)

// Querier is implemented by both *pgxpool.Pool and pgx.Tx.
// Use this interface for functions that can work with or without a transaction.
type Querier interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
	Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error)
}

type DB interface {
	Primary() *pgxpool.Pool
	Replica() *pgxpool.Pool
	ReplicaCount() int
	Close()
}

// pgDatabase wraps a primary pgxpool and zero or more read-replica pools.
type pgDatabase struct {
	primary  *pgxpool.Pool
	replicas []*pgxpool.Pool
}

// Application names the pools report to Postgres (pg_stat_activity.application_name), the same ones
// the TypeScript backend uses so dashboards and connection limits keyed on them keep working.
const (
	ApplicationPrimary  = "infisical-core"
	ApplicationReplica  = "infisical-core-replica"
	ApplicationAuditLog = "infisical-core-audit"
)

// PoolSize bounds one connection pool.
type PoolSize struct {
	Min int32
	Max int32
}

// DefaultPoolSize is used for a pool whose size was not configured.
var DefaultPoolSize = PoolSize{Min: 0, Max: 10}

func (s PoolSize) orDefault() PoolSize {
	if s.Max <= 0 {
		return DefaultPoolSize
	}
	return s
}

// Options configures the primary pool and its read replicas.
type Options struct {
	PrimaryURI string
	// PrimaryRootCert is a base64 PEM CA. Replicas without their own certificate fall back to it.
	PrimaryRootCert string
	ReadReplicas    []config.DBReadReplica
	// Pool is DB_POOL_MIN/DB_POOL_MAX and ReplicaPool is DB_REPLICA_POOL_MIN/DB_REPLICA_POOL_MAX;
	// a zero value means DefaultPoolSize.
	Pool        PoolSize
	ReplicaPool PoolSize
}

// NewPostgresDB creates a connection pool for the primary database and optional read replicas
// with the default pool sizes.
func NewPostgresDB(ctx context.Context, primaryURI, primaryRootCert string, readReplicas []config.DBReadReplica) (DB, error) {
	return Open(ctx, Options{PrimaryURI: primaryURI, PrimaryRootCert: primaryRootCert, ReadReplicas: readReplicas})
}

// Open creates a connection pool for the primary database and one per read replica.
func Open(ctx context.Context, opts Options) (DB, error) {
	primaryPool, err := openPool(ctx, opts.PrimaryURI, opts.PrimaryRootCert, ApplicationPrimary, opts.Pool.orDefault())
	if err != nil {
		return nil, fmt.Errorf("primary db: %w", err)
	}

	replicaPools := make([]*pgxpool.Pool, 0, len(opts.ReadReplicas))
	for i, r := range opts.ReadReplicas {
		rootCert := r.DBRootCert
		if rootCert == "" {
			rootCert = opts.PrimaryRootCert
		}

		pool, err := openPool(ctx, r.DBConnectionURI, rootCert, ApplicationReplica, opts.ReplicaPool.orDefault())
		if err != nil {
			primaryPool.Close()
			for _, p := range replicaPools {
				p.Close()
			}
			return nil, fmt.Errorf("read replica %d: %w", i, err)
		}
		replicaPools = append(replicaPools, pool)
	}

	return &pgDatabase{
		primary:  primaryPool,
		replicas: replicaPools,
	}, nil
}

// OpenAuditLog creates the pool for a dedicated audit log database (AUDIT_LOGS_DB_CONNECTION_URI).
// It has no replicas: Replica returns the same pool, so it can stand in wherever a DB is taken.
func OpenAuditLog(ctx context.Context, uri, rootCert string, size PoolSize) (DB, error) {
	pool, err := openPool(ctx, uri, rootCert, ApplicationAuditLog, size.orDefault())
	if err != nil {
		return nil, fmt.Errorf("audit log db: %w", err)
	}
	return &pgDatabase{primary: pool, replicas: nil}, nil
}

// Primary returns the primary database pool for writes.
func (db *pgDatabase) Primary() *pgxpool.Pool {
	return db.primary
}

// Replica returns a random read-replica pool, or the primary if no replicas are configured.
func (db *pgDatabase) Replica() *pgxpool.Pool {
	if len(db.replicas) == 0 {
		return db.primary
	}
	return db.replicas[rand.IntN(len(db.replicas))]
}

// ReplicaCount returns the number of read replicas configured.
func (db *pgDatabase) ReplicaCount() int {
	return len(db.replicas)
}

// Close closes all connection pools (primary + replicas).
func (db *pgDatabase) Close() {
	db.primary.Close()
	for _, r := range db.replicas {
		r.Close()
	}
}

// openPool creates a pgxpool.Pool from a connection URI and optional base64-encoded root CA cert.
// It mirrors the Node.js parseSslConfig logic:
//   - If dbRootCert is set, TLS is enabled with that CA.
//   - If the URI contains sslmode=verify-ca or verify-full, rejectUnauthorized is true (InsecureSkipVerify = false).
//   - Otherwise when a cert is provided but sslmode is something else (e.g. require), the CA is trusted
//     but server identity is not strictly verified (InsecureSkipVerify = true).
//   - The sslmode param is stripped from the URI before passing to pgx (pgx handles TLS via its own config).
func openPool(ctx context.Context, connURI, dbRootCert, applicationName string, size PoolSize) (*pgxpool.Pool, error) {
	poolCfg, err := poolConfig(connURI, dbRootCert, applicationName, size)
	if err != nil {
		return nil, err
	}

	pool, err := pgxpool.NewWithConfig(ctx, poolCfg)
	if err != nil {
		return nil, fmt.Errorf("creating pool: %w", err)
	}

	if err := pool.Ping(ctx); err != nil {
		pool.Close()
		return nil, fmt.Errorf("pinging database: %w", err)
	}

	return pool, nil
}

func poolConfig(connURI, dbRootCert, applicationName string, size PoolSize) (*pgxpool.Config, error) {
	modifiedURI, tlsCfg, err := parseSslConfig(connURI, dbRootCert)
	if err != nil {
		return nil, err
	}

	poolCfg, err := pgxpool.ParseConfig(modifiedURI)
	if err != nil {
		return nil, fmt.Errorf("parsing connection URI: %w", err)
	}

	poolCfg.MinConns = size.Min
	poolCfg.MaxConns = size.Max
	poolCfg.ConnConfig.RuntimeParams["application_name"] = applicationName

	if tlsCfg != nil {
		poolCfg.ConnConfig.TLSConfig = tlsCfg
	}
	return poolCfg, nil
}

// parseSslConfig mirrors the Node.js parseSslConfig function and additionally
// normalizes the node-postgres-specific "no-verify" sslmode, which pgx/libpq
// reject ("sslmode is invalid"). It returns a possibly modified URI and an
// optional TLS config.
//
// sslmode is stripped from the URI whenever we configure TLS ourselves, because
// pgx applies TLS through ConnConfig.TLSConfig rather than the URI.
//   - dbRootCert set: trust that CA; verify the server cert only for verify-ca
//     and verify-full, otherwise skip verification (InsecureSkipVerify).
//   - dbRootCert empty + sslmode=no-verify: encrypt but skip verification,
//     matching node-postgres semantics.
//   - dbRootCert empty + any other sslmode: leave the URI untouched and let pgx
//     configure TLS natively.
func parseSslConfig(connURI, dbRootCert string) (string, *tls.Config, error) {
	sslMode := sslModeOf(connURI)

	if dbRootCert == "" {
		// pgx does not understand the node-postgres "no-verify" value. Translate
		// it to an encrypted, unverified connection so pgx can parse the URI.
		if strings.EqualFold(sslMode, "no-verify") {
			return stripSslMode(connURI), &tls.Config{InsecureSkipVerify: true}, nil
		}
		return connURI, nil, nil
	}

	caPEM, err := base64.StdEncoding.DecodeString(dbRootCert)
	if err != nil {
		return "", nil, fmt.Errorf("decoding DB_ROOT_CERT base64: %w", err)
	}

	certPool := x509.NewCertPool()
	if !certPool.AppendCertsFromPEM(caPEM) {
		return "", nil, fmt.Errorf("failed to parse DB root certificate PEM")
	}

	tlsCfg := &tls.Config{
		RootCAs:            certPool,
		InsecureSkipVerify: true,
	}

	modifiedURI := connURI
	if sslMode != "" && !strings.EqualFold(sslMode, "disable") {
		modifiedURI = stripSslMode(connURI)

		if strings.EqualFold(sslMode, "verify-ca") || strings.EqualFold(sslMode, "verify-full") {
			tlsCfg.InsecureSkipVerify = false
		}
	}

	return modifiedURI, tlsCfg, nil
}

// sslModeOf returns the sslmode query parameter of a connection URI, or "" if
// the URI cannot be parsed or has no sslmode.
func sslModeOf(connURI string) string {
	parsed, err := url.Parse(connURI)
	if err != nil {
		return ""
	}
	return parsed.Query().Get("sslmode")
}

// stripSslMode removes the sslmode query parameter from a connection URI. pgx
// applies TLS via ConnConfig.TLSConfig rather than the URI, so once we build our
// own tls.Config the param is redundant (and "no-verify" is invalid in pgx).
func stripSslMode(connURI string) string {
	parsed, err := url.Parse(connURI)
	if err != nil {
		return connURI
	}
	q := parsed.Query()
	q.Del("sslmode")
	parsed.RawQuery = q.Encode()
	return parsed.String()
}
