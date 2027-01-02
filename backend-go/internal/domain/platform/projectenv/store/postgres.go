package store

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/projectenv/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const columns = `id, name, slug, position, "projectId", "createdAt", "updatedAt", "deleteAfter", "softDeletedAt", "deletedByUserId", "deletedByIdentityId"`

type Postgres struct{ conn pgtx.Conn }

func NewPostgres(conn pgtx.Conn) *Postgres { return &Postgres{conn: conn} }

func scanEnvironment(row pgx.Row) (*models.Environment, error) {
	var rec models.Record
	err := row.Scan(&rec.ID, &rec.Name, &rec.Slug, &rec.Position, &rec.ProjectID, &rec.CreatedAt,
		&rec.UpdatedAt, &rec.DeleteAfter, &rec.SoftDeletedAt, &rec.DeletedByUserID, &rec.DeletedByIdentityID)
	if err != nil {
		return nil, err
	}
	return models.Restore(rec), nil
}

func (s *Postgres) one(ctx context.Context, q pg.Querier, op, sql string, args pgx.NamedArgs) (*models.Environment, error) {
	env, err := scanEnvironment(q.QueryRow(ctx, sql, args))
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("%s", op).WithErrf("projectenv.store: %s: %w", op, err)
	}
	return env, nil
}

func (s *Postgres) exec(ctx context.Context, op, sql string, args pgx.NamedArgs) error {
	if _, err := s.conn.Writer().Exec(ctx, sql, args); err != nil {
		return errutil.DatabaseErr("%s", op).WithErrf("projectenv.store: %s: %w", op, err)
	}
	return nil
}

func (s *Postgres) FindByID(ctx context.Context, id uuid.UUID) (*models.Environment, error) {
	return s.one(ctx, s.conn.Reader(pgtx.Replica), "Find by id",
		`SELECT `+columns+` FROM project_environments WHERE id = @id AND "deleteAfter" IS NULL`, pgx.NamedArgs{"id": id})
}

// The lookups below guard writes, so they read the primary.

func (s *Postgres) FindInProject(ctx context.Context, id uuid.UUID, projectID string) (*models.Environment, error) {
	return s.one(ctx, s.conn.Reader(pgtx.Primary), "Find one",
		`SELECT `+columns+` FROM project_environments WHERE id = @id AND "projectId" = @projectId AND "deleteAfter" IS NULL`,
		pgx.NamedArgs{"id": id, "projectId": projectID})
}

func (s *Postgres) FindBySlug(ctx context.Context, projectID, slug string) (*models.Environment, error) {
	return s.one(ctx, s.conn.Reader(pgtx.Primary), "Find one",
		`SELECT `+columns+` FROM project_environments WHERE "projectId" = @projectId AND slug = @slug AND "deleteAfter" IS NULL`,
		pgx.NamedArgs{"projectId": projectID, "slug": slug})
}

func (s *Postgres) FindAtPosition(ctx context.Context, projectID string, position int) (*models.Environment, error) {
	return s.one(ctx, s.conn.Reader(pgtx.Primary), "Find one",
		`SELECT `+columns+` FROM project_environments WHERE "projectId" = @projectId AND position = @position AND "deleteAfter" IS NULL LIMIT 1`,
		pgx.NamedArgs{"projectId": projectID, "position": position})
}

func (s *Postgres) FindIncludingDeleted(ctx context.Context, id uuid.UUID) (*models.Environment, error) {
	return s.one(ctx, s.conn.Reader(pgtx.Primary), "Find by id including expired",
		`SELECT `+columns+` FROM project_environments WHERE id = @id`, pgx.NamedArgs{"id": id})
}

func (s *Postgres) FindSlugHolder(ctx context.Context, projectID, slug string) (*models.Environment, error) {
	return s.one(ctx, s.conn.Reader(pgtx.Primary), "Find by slug including expired",
		`SELECT `+columns+` FROM project_environments WHERE "projectId" = @projectId AND slug = @slug LIMIT 1`,
		pgx.NamedArgs{"projectId": projectID, "slug": slug})
}

func (s *Postgres) CountLive(ctx context.Context, projectID string) (int, error) {
	var count int
	err := s.conn.Reader(pgtx.Primary).QueryRow(ctx,
		`SELECT count(*) FROM project_environments WHERE "projectId" = @projectId AND "deleteAfter" IS NULL`,
		pgx.NamedArgs{"projectId": projectID}).Scan(&count)
	if err != nil {
		return 0, errutil.DatabaseErr("Find").WithErrf("projectenv.store.CountLive: %w", err)
	}
	return count, nil
}

func (s *Postgres) LastPosition(ctx context.Context, projectID string) (int, error) {
	args := pgx.NamedArgs{"projectId": projectID}
	if err := s.exec(ctx, "Find last environment position", `SELECT id FROM project_environments WHERE "projectId" = @projectId FOR UPDATE`, args); err != nil {
		return 0, err
	}
	var last int
	err := s.conn.Writer().QueryRow(ctx, `SELECT coalesce(max(position), 0) FROM project_environments WHERE "projectId" = @projectId`, args).Scan(&last)
	if err != nil {
		return 0, errutil.DatabaseErr("Find last environment position").WithErrf("projectenv.store.LastPosition: %w", err)
	}
	return last, nil
}

func (s *Postgres) Insert(ctx context.Context, env NewEnvironment) (*models.Environment, error) {
	return s.one(ctx, s.conn.Writer(), "Create",
		`INSERT INTO project_environments (name, slug, position, "projectId") VALUES (@name, @slug, @position, @projectId) RETURNING `+columns,
		pgx.NamedArgs{"name": env.Name, "slug": env.Slug, "position": env.Position, "projectId": env.ProjectID})
}

func (s *Postgres) Update(ctx context.Context, id uuid.UUID, patch Patch) (*models.Environment, error) {
	return s.one(ctx, s.conn.Writer(), "Update by id", `
		UPDATE project_environments SET name = coalesce(@name, name), slug = coalesce(@slug, slug),
			position = coalesce(@position, position)
		WHERE id = @id RETURNING `+columns,
		pgx.NamedArgs{"id": id, "name": patch.Name, "slug": patch.Slug, "position": patch.Position})
}

func (s *Postgres) ShiftPositionsFrom(ctx context.Context, projectID string, position int) error {
	return s.exec(ctx, "UpdateEnvPos",
		`UPDATE project_environments SET position = position + 1 WHERE "projectId" = @projectId AND position >= @position`,
		pgx.NamedArgs{"projectId": projectID, "position": position})
}

func (s *Postgres) MovePositions(ctx context.Context, projectID string, from, to int) error {
	args := pgx.NamedArgs{"projectId": projectID, "from": from, "to": to}
	if to == -1 {
		return s.ClosePositionGap(ctx, projectID, from)
	}
	if to > from {
		return s.exec(ctx, "UpdateEnvPos",
			`UPDATE project_environments SET position = position - 1 WHERE "projectId" = @projectId AND position <= @to AND position > @from`, args)
	}
	return s.exec(ctx, "UpdateEnvPos",
		`UPDATE project_environments SET position = position + 1 WHERE "projectId" = @projectId AND position >= @to AND position < @from`, args)
}

func (s *Postgres) ClosePositionGap(ctx context.Context, projectID string, position int) error {
	return s.exec(ctx, "UpdateEnvPos",
		`UPDATE project_environments SET position = position - 1 WHERE "projectId" = @projectId AND position > @position`,
		pgx.NamedArgs{"projectId": projectID, "position": position})
}

func (s *Postgres) SoftDelete(ctx context.Context, id uuid.UUID, projectID string, deleteAfter, softDeletedAt time.Time, by DeletedBy, position int) (*models.Environment, error) {
	return s.one(ctx, s.conn.Writer(), "Soft delete environment", `
		UPDATE project_environments SET "deleteAfter" = @deleteAfter, "softDeletedAt" = @softDeletedAt,
			"deletedByUserId" = @userId, "deletedByIdentityId" = @identityId, position = @position
		WHERE id = @id AND "projectId" = @projectId AND "deleteAfter" IS NULL RETURNING `+columns,
		pgx.NamedArgs{
			"id": id, "projectId": projectID, "deleteAfter": deleteAfter, "softDeletedAt": softDeletedAt,
			"userId": by.UserID, "identityId": by.IdentityID, "position": position,
		})
}

func (s *Postgres) Restore(ctx context.Context, id uuid.UUID, projectID string, position int, now time.Time) (*models.Environment, error) {
	return s.one(ctx, s.conn.Writer(), "Restore environment", `
		UPDATE project_environments SET "deleteAfter" = NULL, "softDeletedAt" = NULL, "deletedByUserId" = NULL,
			"deletedByIdentityId" = NULL, position = @position
		WHERE id = @id AND "projectId" = @projectId AND "deleteAfter" IS NOT NULL AND "deleteAfter" > @now RETURNING `+columns,
		pgx.NamedArgs{"id": id, "projectId": projectID, "position": position, "now": now})
}

func (s *Postgres) Delete(ctx context.Context, id uuid.UUID, projectID string) (*models.Environment, error) {
	return s.one(ctx, s.conn.Writer(), "Delete",
		`DELETE FROM project_environments WHERE id = @id AND "projectId" = @projectId RETURNING `+columns,
		pgx.NamedArgs{"id": id, "projectId": projectID})
}

func (s *Postgres) ListExpired(ctx context.Context, now time.Time, limit int) ([]*models.Environment, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `
		SELECT `+columns+` FROM project_environments WHERE "deleteAfter" <= $1 ORDER BY "deleteAfter" LIMIT $2`, now, limit)
	if err == nil {
		var environments []*models.Environment
		environments, err = pgx.CollectRows(rows, func(row pgx.CollectableRow) (*models.Environment, error) {
			return scanEnvironment(row)
		})
		if err == nil {
			return environments, nil
		}
	}
	return nil, errutil.DatabaseErr("Find expired for hard delete").WithErr(err)
}

func (s *Postgres) DeleteIfExpired(ctx context.Context, id uuid.UUID, projectID string, now time.Time) (*models.Environment, error) {
	return s.one(ctx, s.conn.Writer(), "Hard delete environment if expired", `
		DELETE FROM project_environments WHERE id = @id AND "projectId" = @projectId AND "deleteAfter" <= @now
		RETURNING `+columns, pgx.NamedArgs{"id": id, "projectId": projectID, "now": now})
}
