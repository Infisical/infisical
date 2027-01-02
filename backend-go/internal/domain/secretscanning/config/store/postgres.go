package store

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/secretscanning/config/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type Postgres struct{ conn pgtx.Conn }

func NewPostgres(conn pgtx.Conn) *Postgres { return &Postgres{conn: conn} }

type configRow struct {
	ID        uuid.UUID `db:"id"`
	ProjectID string    `db:"projectId"`
	Content   *string   `db:"content"`
	CreatedAt time.Time `db:"createdAt"`
	UpdatedAt time.Time `db:"updatedAt"`
}

func (r configRow) model() *models.Config {
	return &models.Config{ID: r.ID, ProjectID: r.ProjectID, Content: r.Content, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt}
}

func (s *Postgres) FindByProjectID(ctx context.Context, projectID string) (*models.Config, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx,
		`SELECT id, "projectId", content, "createdAt", "updatedAt" FROM secret_scanning_configs WHERE "projectId" = @projectId`,
		pgx.NamedArgs{"projectId": projectID})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find Secret Scanning config").WithErrf("config.FindByProjectID(project=%s): %w", projectID, err)
	}
	row, err := pgx.CollectOneRow(rows, pgx.RowToStructByName[configRow])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find Secret Scanning config").WithErrf("config.FindByProjectID(project=%s): %w", projectID, err)
	}
	return row.model(), nil
}

func (s *Postgres) Upsert(ctx context.Context, projectID string, content *string) (*models.Config, error) {
	rows, err := s.conn.Writer().Query(ctx, `
		INSERT INTO secret_scanning_configs ("projectId", content) VALUES (@projectId, @content)
		ON CONFLICT ("projectId") DO UPDATE SET content = EXCLUDED.content
		RETURNING id, "projectId", content, "createdAt", "updatedAt"`,
		pgx.NamedArgs{"projectId": projectID, "content": content})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to save Secret Scanning config").WithErrf("config.Upsert(project=%s): %w", projectID, err)
	}
	row, err := pgx.CollectOneRow(rows, pgx.RowToStructByName[configRow])
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to save Secret Scanning config").WithErrf("config.Upsert(project=%s): %w", projectID, err)
	}
	return row.model(), nil
}
