package store

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/infisical/api/internal/domain/agentvault/mcpgateway/models"
	proxymodels "github.com/infisical/api/internal/domain/agentvault/proxy/models"
	proxystore "github.com/infisical/api/internal/domain/agentvault/proxy/store"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct {
	conn pgtx.Conn
}

// NewPostgres returns the Store backed by agent_vault_proxies.
func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

const columns = `p.id, p."projectId", pr."orgId", p.hosting, p.name, p.description, p."tokenVersion",
	p.heartbeat, p."heartbeatTTL", p."pollInterval", p."publicUrl", p.enabled, p."createdAt", p."updatedAt"`

const from = `agent_vault_proxies p JOIN projects pr ON pr.id = p."projectId"`

type row struct {
	ID           uuid.UUID  `db:"id"`
	ProjectID    string     `db:"projectId"`
	OrgID        uuid.UUID  `db:"orgId"`
	Hosting      string     `db:"hosting"`
	Name         string     `db:"name"`
	Description  *string    `db:"description"`
	TokenVersion int        `db:"tokenVersion"`
	Heartbeat    *time.Time `db:"heartbeat"`
	HeartbeatTTL *int       `db:"heartbeatTTL"`
	PollInterval int        `db:"pollInterval"`
	PublicURL    *string    `db:"publicUrl"`
	Enabled      bool       `db:"enabled"`
	CreatedAt    time.Time  `db:"createdAt"`
	UpdatedAt    time.Time  `db:"updatedAt"`
}

func (r *row) model() *models.Gateway {
	return models.RestoreGateway(models.Record{
		ID: r.ID, ProjectID: r.ProjectID, OrgID: r.OrgID.String(), Hosting: proxymodels.Hosting(r.Hosting), Name: r.Name,
		Description: r.Description, TokenVersion: r.TokenVersion, Heartbeat: r.Heartbeat, HeartbeatTTL: r.HeartbeatTTL,
		PollInterval: r.PollInterval, PublicURL: r.PublicURL, Enabled: r.Enabled, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt,
	})
}

func dbErr(op string, err error) error {
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.Code == "23505" {
		return ErrNameTaken
	}
	return errutil.DatabaseErr("Failed to query Agent Vault MCP gateways").WithErrf("%s: %w", op, err)
}

func one(rows pgx.Rows, queryErr error, op string) (*models.Gateway, error) {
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

func args(rec models.Record) pgx.NamedArgs {
	return pgx.NamedArgs{
		"id": rec.ID, "projectId": rec.ProjectID, "hosting": string(rec.Hosting), "name": rec.Name,
		"description": rec.Description, "tokenVersion": rec.TokenVersion, "heartbeat": rec.Heartbeat,
		"heartbeatTTL": rec.HeartbeatTTL, "pollInterval": rec.PollInterval, "publicUrl": rec.PublicURL, "enabled": rec.Enabled,
	}
}

func (s *postgres) Create(ctx context.Context, gateway *models.Gateway) (*models.Gateway, error) {
	rows, err := s.conn.Writer().Query(ctx, `
		WITH p AS (
			INSERT INTO agent_vault_proxies ("projectId", type, hosting, name, description, "tokenVersion", "pollInterval",
				"publicUrl", enabled)
			VALUES (@projectId, 'mcp-gateway', @hosting, @name, @description, @tokenVersion, @pollInterval, @publicUrl, @enabled)
			RETURNING *
		)
		SELECT `+columns+` FROM p JOIN projects pr ON pr.id = p."projectId"`, args(gateway.Record()))
	return one(rows, err, "mcpgateway.Create")
}

func (s *postgres) FindInProject(ctx context.Context, id uuid.UUID, projectID string, readFrom pgtx.ReadFrom) (*models.Gateway, error) {
	rows, err := s.conn.Reader(readFrom).Query(ctx, `SELECT `+columns+` FROM `+from+`
		WHERE p.id = @id AND p."projectId" = @projectId AND p.type = 'mcp-gateway'`, pgx.NamedArgs{"id": id, "projectId": projectID})
	return one(rows, err, "mcpgateway.FindInProject")
}

func (s *postgres) FindByName(ctx context.Context, projectID, name string) (*models.Gateway, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT `+columns+` FROM `+from+`
		WHERE p."projectId" = @projectId AND p.type = 'mcp-gateway' AND p.name = @name`, pgx.NamedArgs{"projectId": projectID, "name": name})
	return one(rows, err, "mcpgateway.FindByName")
}

// FindProjectUsingPublicURL runs on the writer: it guards a write under the org's lock.
func (s *postgres) FindProjectUsingPublicURL(ctx context.Context, orgID, publicURL string, excludeID *uuid.UUID) (string, error) {
	var name string
	err := s.conn.Writer().QueryRow(ctx, `SELECT pr.name FROM `+from+`
		WHERE p.type = 'mcp-gateway' AND p."publicUrl" = @publicUrl AND pr."orgId" = @orgId
			AND pr."softDeletedAt" IS NULL AND pr."deleteAfter" IS NULL
			AND (@excludeId::uuid IS NULL OR p.id <> @excludeId::uuid)
		LIMIT 1`, pgx.NamedArgs{"publicUrl": publicURL, "orgId": orgID, "excludeId": excludeID}).Scan(&name)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", dbErr("mcpgateway.FindProjectUsingPublicURL", err)
	}
	return name, nil
}

// CountByProject runs on the writer: it guards a create under the project's lock.
func (s *postgres) CountByProject(ctx context.Context, projectID string) (int, error) {
	var n int
	err := s.conn.Writer().QueryRow(ctx, `SELECT count(*) FROM agent_vault_proxies WHERE "projectId" = @projectId AND type = 'mcp-gateway' AND hosting = 'self-hosted'`,
		pgx.NamedArgs{"projectId": projectID}).Scan(&n)
	if err != nil {
		return 0, dbErr("mcpgateway.CountByProject", err)
	}
	return n, nil
}

func escapeLike(s string) string {
	return strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`).Replace(s)
}

func (s *postgres) List(ctx context.Context, f ListFilter) ([]*models.Gateway, int, error) {
	where := `p."projectId" = @projectId AND p.type = 'mcp-gateway'`
	args := pgx.NamedArgs{"projectId": f.ProjectID, "limit": f.Limit, "offset": f.Offset}
	if f.Search != "" {
		where += ` AND (p.name ILIKE @term OR p.description ILIKE @term)`
		args["term"] = "%" + escapeLike(f.Search) + "%"
	}
	if f.ExcludeManaged {
		where += ` AND p.hosting <> 'managed'`
	}
	reader := s.conn.Reader(f.From)
	var total int
	if err := reader.QueryRow(ctx, `SELECT count(p.id) FROM agent_vault_proxies p WHERE `+where, args).Scan(&total); err != nil {
		return nil, 0, dbErr("mcpgateway.List", err)
	}
	orderColumn := `p."createdAt"`
	if f.OrderBy == proxystore.OrderByName {
		orderColumn = `p.name`
	}
	direction := "ASC"
	if f.Descending {
		direction = "DESC"
	}
	rows, err := reader.Query(ctx, `SELECT `+columns+` FROM `+from+` WHERE `+where+`
		ORDER BY (p.hosting = 'managed') DESC, `+orderColumn+` `+direction+`, p.name ASC
		LIMIT @limit OFFSET @offset`, args)
	if err != nil {
		return nil, 0, dbErr("mcpgateway.List", err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[row])
	if err != nil {
		return nil, 0, dbErr("mcpgateway.List", err)
	}
	out := make([]*models.Gateway, len(found))
	for i := range found {
		out[i] = found[i].model()
	}
	return out, total, nil
}

// EnsureManaged inserts only into a live Agent Vault project; the unique index on a project's managed gateway makes
// a concurrent reader's insert a no-op.
func (s *postgres) EnsureManaged(ctx context.Context, projectID string) (bool, error) {
	var exists bool
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM agent_vault_proxies
		WHERE "projectId" = @projectId AND hosting = 'managed')`, pgx.NamedArgs{"projectId": projectID}).Scan(&exists)
	if err != nil {
		return false, dbErr("mcpgateway.EnsureManaged", err)
	}
	if exists {
		return false, nil
	}
	tag, err := s.conn.Writer().Exec(ctx, `
		INSERT INTO agent_vault_proxies ("projectId", name, type, hosting, enabled, "tokenVersion", "pollInterval")
		SELECT id, @name, 'mcp-gateway', 'managed', true, 0, 60 FROM projects
		WHERE id = @projectId AND type = 'agent-vault' AND "softDeletedAt" IS NULL AND "deleteAfter" IS NULL
		ON CONFLICT DO NOTHING`, pgx.NamedArgs{"projectId": projectID, "name": models.ManagedName})
	if err != nil {
		return false, dbErr("mcpgateway.EnsureManaged", err)
	}
	return tag.RowsAffected() > 0, nil
}

func (s *postgres) Save(ctx context.Context, gateway *models.Gateway) (*models.Gateway, error) {
	rows, err := s.conn.Writer().Query(ctx, `
		WITH p AS (
			UPDATE agent_vault_proxies SET name = @name, description = @description, "tokenVersion" = @tokenVersion,
				heartbeat = @heartbeat, "heartbeatTTL" = @heartbeatTTL, "pollInterval" = @pollInterval,
				"publicUrl" = @publicUrl, enabled = @enabled
			WHERE id = @id AND type = 'mcp-gateway'
			RETURNING *
		)
		SELECT `+columns+` FROM p JOIN projects pr ON pr.id = p."projectId"`, args(gateway.Record()))
	return one(rows, err, "mcpgateway.Save")
}

func (s *postgres) LockForUpdate(ctx context.Context, id uuid.UUID) (bool, error) {
	var found uuid.UUID
	err := s.conn.Writer().QueryRow(ctx, `SELECT id FROM agent_vault_proxies WHERE id = @id AND type = 'mcp-gateway' FOR UPDATE`,
		pgx.NamedArgs{"id": id}).Scan(&found)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, dbErr("mcpgateway.LockForUpdate", err)
	}
	return true, nil
}

func (s *postgres) Delete(ctx context.Context, id uuid.UUID) error {
	if _, err := s.conn.Writer().Exec(ctx, `DELETE FROM agent_vault_proxies WHERE id = @id AND type = 'mcp-gateway'`, pgx.NamedArgs{"id": id}); err != nil {
		return dbErr("mcpgateway.Delete", err)
	}
	return nil
}

func (s *postgres) LockProjectForCreate(ctx context.Context, projectID string) error {
	return s.conn.LockID(ctx, keystore.PgLockCreateAgentVaultProxy(projectID))
}

func (s *postgres) LockOrgPublicURLs(ctx context.Context, orgID string) error {
	return s.conn.LockID(ctx, keystore.PgLockAgentVaultProxyPublicUrl(orgID))
}
