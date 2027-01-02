package store

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/certificates/certificatecleanup/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct{ conn pgtx.Conn }

func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

const columns = `id, "projectId", "isEnabled", "postExpiryRetentionDays", "skipCertsWithActiveSyncs", "lastRunStatus",
	"lastRunAt", "lastRunCertsDeleted", "lastRunMessage", "createdAt", "updatedAt"`

func scan(op string, row pgx.Row) (*models.Config, error) {
	var r models.Record
	err := row.Scan(&r.ID, &r.ProjectID, &r.IsEnabled, &r.PostExpiryRetentionDays, &r.SkipCertsWithActiveSyncs, &r.LastRunStatus,
		&r.LastRunAt, &r.LastRunCertsDeleted, &r.LastRunMessage, &r.CreatedAt, &r.UpdatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to access certificate cleanup config").WithErrf("certificatecleanup.%s: %w", op, err)
	}
	c := models.RestoreConfig(r)
	return c, nil
}

func (s *postgres) FindByProjectID(ctx context.Context, projectID string) (*models.Config, error) {
	return scan("FindByProjectID", s.conn.Reader(pgtx.Replica).QueryRow(ctx,
		`SELECT `+columns+` FROM certificate_cleanup_configs WHERE "projectId" = @projectId`, pgx.NamedArgs{"projectId": projectID}))
}

func (s *postgres) FindByProjectIDForUpdate(ctx context.Context, projectID string) (*models.Config, error) {
	return scan("FindByProjectIDForUpdate", s.conn.Writer().QueryRow(ctx,
		`SELECT `+columns+` FROM certificate_cleanup_configs WHERE "projectId" = @projectId FOR UPDATE`, pgx.NamedArgs{"projectId": projectID}))
}

func (s *postgres) Create(ctx context.Context, c *models.Config) (*models.Config, error) {
	r := c.Record()
	return scan("Create", s.conn.Writer().QueryRow(ctx,
		`INSERT INTO certificate_cleanup_configs (id, "projectId", "isEnabled", "postExpiryRetentionDays", "skipCertsWithActiveSyncs")
		 VALUES (@id, @projectId, @isEnabled, @days, @skip) RETURNING `+columns,
		pgx.NamedArgs{"id": r.ID, "projectId": r.ProjectID, "isEnabled": r.IsEnabled, "days": r.PostExpiryRetentionDays, "skip": r.SkipCertsWithActiveSyncs}))
}

func (s *postgres) UpdateSettings(ctx context.Context, c *models.Config) (*models.Config, error) {
	r := c.Record()
	return scan("UpdateSettings", s.conn.Writer().QueryRow(ctx,
		`UPDATE certificate_cleanup_configs SET "isEnabled" = @isEnabled, "postExpiryRetentionDays" = @days,
		 "skipCertsWithActiveSyncs" = @skip WHERE id = @id RETURNING `+columns,
		pgx.NamedArgs{"id": r.ID, "isEnabled": r.IsEnabled, "days": r.PostExpiryRetentionDays, "skip": r.SkipCertsWithActiveSyncs}))
}
