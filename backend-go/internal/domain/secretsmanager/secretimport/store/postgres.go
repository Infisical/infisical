package store

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/secretsmanager/secretimport/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct {
	conn pgtx.Conn
}

func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

const columns = `i.id, i.version, i."importPath", i."importEnv", i.position, i."createdAt", i."updatedAt", i."folderId",
	i."isReplication", i."isReplicationSuccess", i."replicationStatus", i."lastReplicated", i."isReserved"`

// liveSource keeps imports whose source environment and project are not being deleted.
const liveSource = `JOIN project_environments e ON e.id = i."importEnv"
	LEFT JOIN projects p ON p.id = e."projectId"
	WHERE e."deleteAfter" IS NULL AND p."deleteAfter" IS NULL`

func scanInto(s pgx.Row, extra ...any) (*models.Import, error) {
	var r models.Record
	dest := append([]any{&r.ID, &r.Version, &r.ImportPath, &r.ImportEnv, &r.Position, &r.CreatedAt, &r.UpdatedAt, &r.FolderID,
		&r.IsReplication, &r.IsReplicationSuccess, &r.ReplicationStatus, &r.LastReplicated, &r.IsReserved}, extra...)
	if err := s.Scan(dest...); err != nil {
		return nil, err
	}
	return models.Restore(r), nil
}

type querier interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

func one(ctx context.Context, q querier, name, sql string, args pgx.NamedArgs) (*models.Import, error) {
	imp, err := scanInto(q.QueryRow(ctx, sql, args))
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find secret import").WithErrf("secretimport.%s: %w", name, err)
	}
	return imp, nil
}

func (s *postgres) FindByID(ctx context.Context, id uuid.UUID) (*models.Import, error) {
	return one(ctx, s.conn.Reader(pgtx.Replica), "FindByID", `SELECT `+columns+` FROM secret_imports i WHERE i.id = @id`, pgx.NamedArgs{"id": id})
}

func (s *postgres) FindInFolder(ctx context.Context, folderID, id uuid.UUID) (*models.Import, error) {
	// Guards a write: the caller saves what it reads.
	return one(ctx, s.conn.Reader(pgtx.Primary), "FindInFolder",
		`SELECT `+columns+` FROM secret_imports i WHERE i.id = @id AND i."folderId" = @folderId`,
		pgx.NamedArgs{"id": id, "folderId": folderID})
}

func (s *postgres) FindReading(ctx context.Context, folderID, sourceEnv uuid.UUID, sourcePath string) (*models.Import, error) {
	return one(ctx, s.conn.Reader(pgtx.Replica), "FindReading",
		`SELECT `+columns+` FROM secret_imports i WHERE i."folderId" = @folderId AND i."importEnv" = @env AND i."importPath" = @path LIMIT 1`,
		pgx.NamedArgs{"folderId": folderID, "env": sourceEnv, "path": sourcePath})
}

func (s *postgres) List(ctx context.Context, f ListFilter) ([]Listed, error) {
	sql := `SELECT ` + columns + `, e.id, e.slug, e.name, e."projectId", p.name FROM secret_imports i ` + liveSource +
		` AND i."folderId" = @folderId`
	args := pgx.NamedArgs{"folderId": f.FolderID}
	if f.Search != "" {
		sql += ` AND i."importPath" ILIKE '%' || @search || '%'`
		args["search"] = escapeLike(f.Search)
	}
	if f.ExcludeReplication {
		sql += ` AND i."isReplication" = false`
	}
	sql += ` ORDER BY i.position ASC`
	if f.Limit > 0 {
		sql += ` LIMIT @limit OFFSET @offset`
		args["limit"], args["offset"] = f.Limit, f.Offset
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, sql, args)
	if err != nil {
		return nil, errutil.DatabaseErr("Find secret imports").WithErrf("secretimport.List: %w", err)
	}
	defer rows.Close()
	out := []Listed{}
	for rows.Next() {
		var src SourceEnv
		imp, err := scanInto(rows, &src.ID, &src.Slug, &src.Name, &src.ProjectID, &src.ProjectName)
		if err != nil {
			return nil, errutil.DatabaseErr("Find secret imports").WithErrf("secretimport.List: %w", err)
		}
		out = append(out, Listed{Import: imp, Source: src})
	}
	if err := rows.Err(); err != nil {
		return nil, errutil.DatabaseErr("Find secret imports").WithErrf("secretimport.List: %w", err)
	}
	return out, nil
}

func (s *postgres) ListReadable(ctx context.Context, folderIDs []uuid.UUID) ([]Listed, error) {
	return s.listed(ctx, "ListReadable", `SELECT `+columns+`, e.id, e.slug, e.name, e."projectId", p.name FROM secret_imports i
		JOIN project_environments e ON e.id = i."importEnv"
		JOIN projects p ON p.id = e."projectId"
		WHERE e."deleteAfter" IS NULL AND p."deleteAfter" IS NULL
		AND i."folderId" = ANY(@ids) AND i."isReplication" = false
		ORDER BY i.position ASC`, pgx.NamedArgs{"ids": folderIDs})
}

func (s *postgres) FindManyWithSource(ctx context.Context, ids []uuid.UUID) ([]Listed, error) {
	return s.listed(ctx, "FindManyWithSource", `SELECT `+columns+`, e.id, e.slug, e.name, e."projectId", NULL::text FROM secret_imports i
		JOIN project_environments e ON e.id = i."importEnv"
		WHERE e."deleteAfter" IS NULL AND i.id = ANY(@ids)`, pgx.NamedArgs{"ids": ids})
}

func (s *postgres) listed(ctx context.Context, name, sql string, args pgx.NamedArgs) ([]Listed, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, sql, args)
	if err != nil {
		return nil, errutil.DatabaseErr("Find secret imports").WithErrf("secretimport.%s: %w", name, err)
	}
	defer rows.Close()
	out := []Listed{}
	for rows.Next() {
		var src SourceEnv
		imp, err := scanInto(rows, &src.ID, &src.Slug, &src.Name, &src.ProjectID, &src.ProjectName)
		if err != nil {
			return nil, errutil.DatabaseErr("Find secret imports").WithErrf("secretimport.%s: %w", name, err)
		}
		out = append(out, Listed{Import: imp, Source: src})
	}
	if err := rows.Err(); err != nil {
		return nil, errutil.DatabaseErr("Find secret imports").WithErrf("secretimport.%s: %w", name, err)
	}
	return out, nil
}

func escapeLike(s string) string {
	out := make([]rune, 0, len(s))
	for _, r := range s {
		if r == '%' || r == '_' || r == '\\' {
			out = append(out, '\\')
		}
		out = append(out, r)
	}
	return string(out)
}

func (s *postgres) ListAllInFolder(ctx context.Context, folderID uuid.UUID) ([]*models.Import, error) {
	// Runs under the folder lock to guard the write that follows.
	rows, err := s.conn.Reader(pgtx.Primary).Query(ctx,
		`SELECT `+columns+` FROM secret_imports i WHERE i."folderId" = @folderId ORDER BY i.position ASC`, pgx.NamedArgs{"folderId": folderID})
	if err != nil {
		return nil, errutil.DatabaseErr("Find secret imports").WithErrf("secretimport.ListAllInFolder: %w", err)
	}
	defer rows.Close()
	out := []*models.Import{}
	for rows.Next() {
		imp, err := scanInto(rows)
		if err != nil {
			return nil, errutil.DatabaseErr("Find secret imports").WithErrf("secretimport.ListAllInFolder: %w", err)
		}
		out = append(out, imp)
	}
	return out, rows.Err()
}

func (s *postgres) CountInFolder(ctx context.Context, folderID uuid.UUID) (int, error) {
	var n int
	// Guards the limit check of a write.
	err := s.conn.Reader(pgtx.Primary).QueryRow(ctx, `SELECT count(i.id) FROM secret_imports i `+liveSource+
		` AND i."folderId" = @folderId AND (i."isReserved" = false OR i."isReserved" IS NULL)`, pgx.NamedArgs{"folderId": folderID}).Scan(&n)
	if err != nil {
		return 0, errutil.DatabaseErr("Count secret imports by folder").WithErrf("secretimport.CountInFolder: %w", err)
	}
	return n, nil
}

func (s *postgres) LastPosition(ctx context.Context, folderID uuid.UUID) (int, error) {
	var last *int
	err := s.conn.Reader(pgtx.Primary).QueryRow(ctx, `SELECT max(position) FROM secret_imports WHERE "folderId" = @folderId`,
		pgx.NamedArgs{"folderId": folderID}).Scan(&last)
	if err != nil {
		return 0, errutil.DatabaseErr("Find last import position").WithErrf("secretimport.LastPosition: %w", err)
	}
	if last == nil {
		return 0, nil
	}
	return *last, nil
}

func (s *postgres) Create(ctx context.Context, imp *models.Import) (*models.Import, error) {
	r := imp.Record()
	return one(ctx, s.conn.Writer(), "Create", `INSERT INTO secret_imports AS i
		(id, version, "importPath", "importEnv", position, "folderId", "isReplication", "isReserved")
		VALUES (@id, @version, @importPath, @importEnv, @position, @folderId, @isReplication, @isReserved)
		RETURNING `+columns, pgx.NamedArgs{
		"id": r.ID, "version": r.Version, "importPath": r.ImportPath, "importEnv": r.ImportEnv, "position": r.Position,
		"folderId": r.FolderID, "isReplication": r.IsReplication, "isReserved": r.IsReserved,
	})
}

func (s *postgres) Save(ctx context.Context, imp *models.Import) (*models.Import, error) {
	r := imp.Record()
	return one(ctx, s.conn.Writer(), "Save", `UPDATE secret_imports AS i
		SET "importPath" = @importPath, "importEnv" = @importEnv, position = @position, "updatedAt" = @now
		WHERE i.id = @id RETURNING `+columns, pgx.NamedArgs{
		"id": r.ID, "importPath": r.ImportPath, "importEnv": r.ImportEnv, "position": r.Position, "now": time.Now(),
	})
}

func (s *postgres) Delete(ctx context.Context, folderID, id uuid.UUID) (*models.Import, error) {
	return one(ctx, s.conn.Writer(), "Delete",
		`DELETE FROM secret_imports AS i WHERE i.id = @id AND i."folderId" = @folderId RETURNING `+columns,
		pgx.NamedArgs{"id": id, "folderId": folderID})
}

func (s *postgres) Shift(ctx context.Context, folderID uuid.UUID, position, target, step int) error {
	var sql string
	switch {
	case target == -1:
		sql = `UPDATE secret_imports SET position = position - @step WHERE "folderId" = @folderId AND position > @position`
	case target > position:
		sql = `UPDATE secret_imports SET position = position - @step WHERE "folderId" = @folderId AND position <= @target AND position > @position`
	default:
		sql = `UPDATE secret_imports SET position = position + @step WHERE "folderId" = @folderId AND position >= @target AND position < @position`
	}
	_, err := s.conn.Writer().Exec(ctx, sql, pgx.NamedArgs{"folderId": folderID, "position": position, "target": target, "step": step})
	if err != nil {
		return errutil.DatabaseErr("Update position").WithErrf("secretimport.Shift: %w", err)
	}
	return nil
}

func (s *postgres) SetPositions(ctx context.Context, positions map[uuid.UUID]int) error {
	ids := make([]uuid.UUID, 0, len(positions))
	values := make([]int, 0, len(positions))
	for id, pos := range positions {
		ids = append(ids, id)
		values = append(values, pos)
	}
	_, err := s.conn.Writer().Exec(ctx, `UPDATE secret_imports AS i SET position = u.position
		FROM unnest(@ids::uuid[], @positions::int[]) AS u(id, position) WHERE i.id = u.id`,
		pgx.NamedArgs{"ids": ids, "positions": values})
	if err != nil {
		return errutil.DatabaseErr("Bulk update position").WithErrf("secretimport.SetPositions: %w", err)
	}
	return nil
}
