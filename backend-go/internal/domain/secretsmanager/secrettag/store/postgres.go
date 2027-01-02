package store

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/secretsmanager/secrettag/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct {
	conn pgtx.Conn
}

// NewPostgres returns the Store backed by the secret_tags table.
func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

const columns = `id, slug, color, "projectId", "createdBy", "createdByActorType", "createdAt", "updatedAt"`

type row struct {
	ID                 uuid.UUID  `db:"id"`
	Slug               string     `db:"slug"`
	Color              *string    `db:"color"`
	ProjectID          string     `db:"projectId"`
	CreatedBy          *uuid.UUID `db:"createdBy"`
	CreatedByActorType string     `db:"createdByActorType"`
	CreatedAt          time.Time  `db:"createdAt"`
	UpdatedAt          time.Time  `db:"updatedAt"`
}

func (r *row) model() *models.Tag {
	return models.Restore(models.Record{
		ID: r.ID, Slug: r.Slug, Color: r.Color, ProjectID: r.ProjectID, CreatedBy: r.CreatedBy,
		CreatedByActorType: r.CreatedByActorType, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt,
	})
}

func one(rows pgx.Rows, queryErr error, op string) (*models.Tag, error) {
	if queryErr != nil {
		return nil, errutil.DatabaseErr("Failed to query secret tags").WithErrf("%s: %w", op, queryErr)
	}
	r, err := pgx.CollectExactlyOneRow(rows, pgx.RowToStructByName[row])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to query secret tags").WithErrf("%s: %w", op, err)
	}
	return r.model(), nil
}

func (s *postgres) Create(ctx context.Context, tag *models.Tag) (*models.Tag, error) {
	rec := tag.Record()
	rows, err := s.conn.Writer().Query(ctx, `
		INSERT INTO secret_tags (id, slug, color, "projectId", "createdBy", "createdByActorType")
		VALUES (@id, @slug, @color, @projectId, @createdBy, @createdByActorType)
		RETURNING `+columns, pgx.NamedArgs{
		"id": rec.ID, "slug": rec.Slug, "color": rec.Color, "projectId": rec.ProjectID,
		"createdBy": rec.CreatedBy, "createdByActorType": rec.CreatedByActorType,
	})
	return one(rows, err, "secrettag.Create")
}

func (s *postgres) FindByID(ctx context.Context, id uuid.UUID) (*models.Tag, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT `+columns+` FROM secret_tags WHERE id = @id`, pgx.NamedArgs{"id": id})
	return one(rows, err, "secrettag.FindByID")
}

func (s *postgres) FindBySlug(ctx context.Context, projectID, slug string) (*models.Tag, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx,
		`SELECT `+columns+` FROM secret_tags WHERE "projectId" = @projectId AND slug = @slug LIMIT 1`,
		pgx.NamedArgs{"projectId": projectID, "slug": slug})
	return one(rows, err, "secrettag.FindBySlug")
}

func (s *postgres) ListByProject(ctx context.Context, projectID string) ([]*models.Tag, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx,
		`SELECT `+columns+` FROM secret_tags WHERE "projectId" = @projectId ORDER BY "createdAt" ASC, id ASC`,
		pgx.NamedArgs{"projectId": projectID})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list secret tags").WithErrf("secrettag.ListByProject: %w", err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[row])
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list secret tags").WithErrf("secrettag.ListByProject: %w", err)
	}
	tags := make([]*models.Tag, len(found))
	for i := range found {
		tags[i] = found[i].model()
	}
	return tags, nil
}

// CountByProject reads the primary: it backs a limit check that must see writes just made.
func (s *postgres) CountByProject(ctx context.Context, projectID string) (int, error) {
	var count int
	err := s.conn.Reader(pgtx.Primary).QueryRow(ctx, `SELECT count(*) FROM secret_tags WHERE "projectId" = @projectId`,
		pgx.NamedArgs{"projectId": projectID}).Scan(&count)
	if err != nil {
		return 0, errutil.DatabaseErr("Failed to count secret tags").WithErrf("secrettag.CountByProject: %w", err)
	}
	return count, nil
}

func (s *postgres) Save(ctx context.Context, tag *models.Tag) (*models.Tag, error) {
	rec := tag.Record()
	rows, err := s.conn.Writer().Query(ctx, `
		UPDATE secret_tags
		SET slug = @slug, color = @color, "updatedAt" = now()
		WHERE id = @id
		RETURNING `+columns, pgx.NamedArgs{"id": rec.ID, "slug": rec.Slug, "color": rec.Color})
	return one(rows, err, "secrettag.Save")
}

func (s *postgres) Delete(ctx context.Context, id uuid.UUID) (*models.Tag, error) {
	rows, err := s.conn.Writer().Query(ctx, `DELETE FROM secret_tags WHERE id = @id RETURNING `+columns, pgx.NamedArgs{"id": id})
	return one(rows, err, "secrettag.Delete")
}
