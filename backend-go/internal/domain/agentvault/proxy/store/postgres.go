package store

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/infisical/api/internal/domain/agentvault/proxy/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct {
	conn pgtx.Conn
}

// NewPostgres returns the Store backed by agent_vault_proxies.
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
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.Code == "23505" {
		return ErrNameTaken
	}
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

func (s *postgres) Create(ctx context.Context, proxy *models.Proxy) (*models.Proxy, error) {
	rec := proxy.Record()
	rows, err := s.conn.Writer().Query(ctx, `
		WITH p AS (
			INSERT INTO agent_vault_proxies (id, "projectId", type, hosting, name, description, "tokenVersion",
				"rootCaCertificate", "encryptedRootCaPrivateKey", "rootCaFingerprint", "rootCaExpiresAt",
				"trafficPolicy", "allowedHosts", "pollInterval", enabled)
			VALUES (@id, @projectId, @type, @hosting, @name, @description, @tokenVersion,
				@rootCaCertificate, @encryptedRootCaPrivateKey, @rootCaFingerprint, @rootCaExpiresAt,
				@trafficPolicy, @allowedHosts, @pollInterval, @enabled)
			RETURNING *
		)
		SELECT `+columns+` FROM p JOIN projects pr ON pr.id = p."projectId"`, s.args(rec))
	return one(rows, err, "agentvaultproxy.Create")
}

func (s *postgres) args(rec models.Record) pgx.NamedArgs {
	return pgx.NamedArgs{
		"id": rec.ID, "projectId": rec.ProjectID, "type": string(rec.Type), "hosting": string(rec.Hosting),
		"name": rec.Name, "description": rec.Description, "tokenVersion": rec.TokenVersion,
		"rootCaCertificate": rec.RootCaCertificate, "encryptedRootCaPrivateKey": rec.EncryptedRootCaPrivateKey,
		"rootCaFingerprint": rec.RootCaFingerprint, "rootCaExpiresAt": rec.RootCaExpiresAt,
		"heartbeat": rec.Heartbeat, "heartbeatTTL": rec.HeartbeatTTL,
		"trafficPolicy": string(rec.TrafficPolicy), "allowedHosts": rec.AllowedHosts, "pollInterval": rec.PollInterval,
		"enabled": rec.Enabled,
	}
}

func (s *postgres) FindInProject(ctx context.Context, id uuid.UUID, projectID string, readFrom pgtx.ReadFrom) (*models.Proxy, error) {
	rows, err := s.conn.Reader(readFrom).Query(ctx, `SELECT `+columns+` FROM `+from+`
		WHERE p.id = @id AND p."projectId" = @projectId AND p.type = 'proxy'`, pgx.NamedArgs{"id": id, "projectId": projectID})
	return one(rows, err, "agentvaultproxy.FindInProject")
}

func (s *postgres) FindByName(ctx context.Context, projectID, name string) (*models.Proxy, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT `+columns+` FROM `+from+`
		WHERE p."projectId" = @projectId AND p.type = 'proxy' AND p.name = @name`, pgx.NamedArgs{"projectId": projectID, "name": name})
	return one(rows, err, "agentvaultproxy.FindByName")
}

// CountByProject runs on the writer: it guards a create under the project's lock.
func (s *postgres) CountByProject(ctx context.Context, projectID string) (int, error) {
	var n int
	err := s.conn.Writer().QueryRow(ctx, `SELECT count(*) FROM agent_vault_proxies WHERE "projectId" = @projectId AND type = 'proxy'`,
		pgx.NamedArgs{"projectId": projectID}).Scan(&n)
	if err != nil {
		return 0, dbErr("agentvaultproxy.CountByProject", err)
	}
	return n, nil
}

func escapeLike(s string) string {
	return strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`).Replace(s)
}

func (s *postgres) List(ctx context.Context, f ListFilter) ([]*models.Proxy, int, error) {
	where := `p."projectId" = @projectId AND p.type = 'proxy'`
	args := pgx.NamedArgs{"projectId": f.ProjectID, "limit": f.Limit, "offset": f.Offset}
	if f.Search != "" {
		where += ` AND (p.name ILIKE @term OR p.description ILIKE @term)`
		args["term"] = "%" + escapeLike(f.Search) + "%"
	}
	var total int
	if err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, `SELECT count(p.id) FROM agent_vault_proxies p WHERE `+where, args).Scan(&total); err != nil {
		return nil, 0, dbErr("agentvaultproxy.List", err)
	}
	orderColumn := `p."createdAt"`
	if f.OrderBy == OrderByName {
		orderColumn = `p.name`
	}
	direction := "ASC"
	if f.Descending {
		direction = "DESC"
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT `+columns+` FROM `+from+` WHERE `+where+`
		ORDER BY (p.hosting = 'managed') DESC, `+orderColumn+` `+direction+`, p.name ASC
		LIMIT @limit OFFSET @offset`, args)
	if err != nil {
		return nil, 0, dbErr("agentvaultproxy.List", err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[row])
	if err != nil {
		return nil, 0, dbErr("agentvaultproxy.List", err)
	}
	out := make([]*models.Proxy, len(found))
	for i := range found {
		out[i] = found[i].model()
	}
	return out, total, nil
}

func (s *postgres) Save(ctx context.Context, proxy *models.Proxy) (*models.Proxy, error) {
	rows, err := s.conn.Writer().Query(ctx, `
		WITH p AS (
			UPDATE agent_vault_proxies SET name = @name, description = @description, "tokenVersion" = @tokenVersion,
				"rootCaCertificate" = @rootCaCertificate, "encryptedRootCaPrivateKey" = @encryptedRootCaPrivateKey,
				"rootCaFingerprint" = @rootCaFingerprint, "rootCaExpiresAt" = @rootCaExpiresAt,
				heartbeat = @heartbeat, "heartbeatTTL" = @heartbeatTTL, "trafficPolicy" = @trafficPolicy,
				"allowedHosts" = @allowedHosts, "pollInterval" = @pollInterval
			WHERE id = @id
			RETURNING *
		)
		SELECT `+columns+` FROM p JOIN projects pr ON pr.id = p."projectId"`, s.args(proxy.Record()))
	return one(rows, err, "agentvaultproxy.Save")
}

func (s *postgres) Delete(ctx context.Context, id uuid.UUID) error {
	if _, err := s.conn.Writer().Exec(ctx, `DELETE FROM agent_vault_proxies WHERE id = @id`, pgx.NamedArgs{"id": id}); err != nil {
		return dbErr("agentvaultproxy.Delete", err)
	}
	return nil
}

func (s *postgres) LockProjectForCreate(ctx context.Context, projectID string) error {
	return s.conn.LockID(ctx, keystore.PgLockCreateAgentVaultProxy(projectID))
}
