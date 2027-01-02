// Package store reads and writes the agent_vault_proxies rows a running proxy or MCP gateway acts on with its own
// token: either type, addressed by id alone.
package store

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/agentvault/proxy/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// StoredRootCa is the certificate authority written to a proxy that has none.
type StoredRootCa struct {
	Certificate         string
	EncryptedPrivateKey []byte
	Fingerprint         string
	ExpiresAt           time.Time
}

// Store holds what a running proxy reads and writes about itself. Lookups return (nil, nil) when the row is absent.
// Every write is tied to the token version the caller was checked against, so a rotation or revoke that landed in
// between leaves no row to write.
type Store interface {
	Find(ctx context.Context, id uuid.UUID, from pgtx.ReadFrom) (*models.Proxy, error)
	RecordHeartbeat(ctx context.Context, id uuid.UUID, tokenVersion int, at time.Time) (*models.Proxy, error)
	StoreRootCaIfMissing(ctx context.Context, id uuid.UUID, tokenVersion int, ca StoredRootCa) (bool, error)
	RecordRootCaFingerprint(ctx context.Context, id uuid.UUID, tokenVersion int, fingerprint string, expiresAt time.Time) (bool, error)
}

type postgres struct {
	conn pgtx.Conn
}

func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

const columns = `p.id, p."projectId", pr."orgId", p.type, p.hosting, p.name, p.description, p."tokenVersion",
	p."rootCaCertificate", p."encryptedRootCaPrivateKey", p."rootCaFingerprint", p."rootCaExpiresAt",
	p.heartbeat, p."heartbeatTTL", p."trafficPolicy", p."allowedHosts", p."pollInterval", p."publicUrl", p.enabled,
	p."createdAt", p."updatedAt"`

const from = `agent_vault_proxies p JOIN projects pr ON pr.id = p."projectId"`

type row struct {
	ID                        uuid.UUID  `db:"id"`
	ProjectID                 string     `db:"projectId"`
	OrgID                     uuid.UUID  `db:"orgId"`
	Type                      string     `db:"type"`
	Hosting                   string     `db:"hosting"`
	Name                      string     `db:"name"`
	Description               *string    `db:"description"`
	TokenVersion              int        `db:"tokenVersion"`
	RootCaCertificate         *string    `db:"rootCaCertificate"`
	EncryptedRootCaPrivateKey []byte     `db:"encryptedRootCaPrivateKey"`
	RootCaFingerprint         *string    `db:"rootCaFingerprint"`
	RootCaExpiresAt           *time.Time `db:"rootCaExpiresAt"`
	Heartbeat                 *time.Time `db:"heartbeat"`
	HeartbeatTTL              *int       `db:"heartbeatTTL"`
	TrafficPolicy             string     `db:"trafficPolicy"`
	AllowedHosts              *string    `db:"allowedHosts"`
	PollInterval              int        `db:"pollInterval"`
	PublicURL                 *string    `db:"publicUrl"`
	Enabled                   bool       `db:"enabled"`
	CreatedAt                 time.Time  `db:"createdAt"`
	UpdatedAt                 time.Time  `db:"updatedAt"`
}

func (r *row) model() *models.Proxy {
	return models.RestoreProxy(models.Record{
		ID: r.ID, ProjectID: r.ProjectID, OrgID: r.OrgID.String(), Type: models.Type(r.Type), Hosting: models.Hosting(r.Hosting),
		Name: r.Name, Description: r.Description, TokenVersion: r.TokenVersion, RootCaCertificate: r.RootCaCertificate,
		EncryptedRootCaPrivateKey: r.EncryptedRootCaPrivateKey, RootCaFingerprint: r.RootCaFingerprint,
		RootCaExpiresAt: r.RootCaExpiresAt, Heartbeat: r.Heartbeat, HeartbeatTTL: r.HeartbeatTTL,
		TrafficPolicy: models.TrafficPolicy(r.TrafficPolicy), AllowedHosts: r.AllowedHosts, PollInterval: r.PollInterval,
		PublicURL: r.PublicURL, Enabled: r.Enabled, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt,
	})
}

func dbErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to query Agent Vault proxies").WithErrf("%s: %w", op, err)
}

func one(rows pgx.Rows, queryErr error, op string) (*models.Proxy, error) {
	if queryErr != nil {
		return nil, dbErr(op, queryErr)
	}
	r, err := pgx.CollectExactlyOneRow(rows, pgx.RowToStructByName[row])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	if err != nil {
		return nil, dbErr(op, err)
	}
	return r.model(), nil
}

func (s *postgres) Find(ctx context.Context, id uuid.UUID, from pgtx.ReadFrom) (*models.Proxy, error) {
	rows, err := s.conn.Reader(from).Query(ctx, `SELECT `+columns+`
		FROM agent_vault_proxies p JOIN projects pr ON pr.id = p."projectId" WHERE p.id = @id`, pgx.NamedArgs{"id": id})
	return one(rows, err, "proxyagent.Find")
}

// RecordHeartbeat copies pollInterval into heartbeatTTL in the same statement: two statements could straddle a
// settings save, and health is judged against the interval the process was running at.
func (s *postgres) RecordHeartbeat(ctx context.Context, id uuid.UUID, tokenVersion int, at time.Time) (*models.Proxy, error) {
	rows, err := s.conn.Writer().Query(ctx, `
		WITH p AS (
			UPDATE agent_vault_proxies SET heartbeat = @at, "heartbeatTTL" = "pollInterval"
			WHERE id = @id AND "tokenVersion" = @tokenVersion
			RETURNING *
		)
		SELECT `+columns+` FROM p JOIN projects pr ON pr.id = p."projectId"`,
		pgx.NamedArgs{"id": id, "tokenVersion": tokenVersion, "at": at})
	return one(rows, err, "proxyagent.RecordHeartbeat")
}

// StoreRootCaIfMissing only fills an empty CA, so of several racing starts one wins and the rest read its CA back.
func (s *postgres) StoreRootCaIfMissing(ctx context.Context, id uuid.UUID, tokenVersion int, ca StoredRootCa) (bool, error) {
	tag, err := s.conn.Writer().Exec(ctx, `UPDATE agent_vault_proxies SET "rootCaCertificate" = @certificate,
			"encryptedRootCaPrivateKey" = @key, "rootCaFingerprint" = @fingerprint, "rootCaExpiresAt" = @expiresAt
		WHERE id = @id AND "tokenVersion" = @tokenVersion AND "rootCaCertificate" IS NULL`,
		pgx.NamedArgs{"id": id, "tokenVersion": tokenVersion, "certificate": ca.Certificate, "key": ca.EncryptedPrivateKey,
			"fingerprint": ca.Fingerprint, "expiresAt": ca.ExpiresAt})
	if err != nil {
		return false, dbErr("proxyagent.StoreRootCaIfMissing", err)
	}
	return tag.RowsAffected() > 0, nil
}

func (s *postgres) RecordRootCaFingerprint(ctx context.Context, id uuid.UUID, tokenVersion int, fingerprint string, expiresAt time.Time) (bool, error) {
	tag, err := s.conn.Writer().Exec(ctx, `UPDATE agent_vault_proxies SET "rootCaFingerprint" = @fingerprint, "rootCaExpiresAt" = @expiresAt
		WHERE id = @id AND "tokenVersion" = @tokenVersion`,
		pgx.NamedArgs{"id": id, "tokenVersion": tokenVersion, "fingerprint": fingerprint, "expiresAt": expiresAt})
	if err != nil {
		return false, dbErr("proxyagent.RecordRootCaFingerprint", err)
	}
	return tag.RowsAffected() > 0, nil
}
