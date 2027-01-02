package store

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/projectfoldergrant/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct{ conn pgtx.Conn }

func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

const columns = `g.id, g."sourceProjectId", g."sourceFolderId", g."targetProjectId", g."createdAt", g."updatedAt"`

func recordFields(r *models.Record) []any {
	return []any{&r.ID, &r.SourceProjectID, &r.SourceFolderID, &r.TargetProjectID, &r.CreatedAt, &r.UpdatedAt}
}

func scanGrant(row pgx.Row, operation string) (*models.Grant, error) {
	var r models.Record
	err := row.Scan(recordFields(&r)...)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent grant
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load project folder grant").WithName(operation).WithErr(err)
	}
	return models.Restore(&r), nil
}

func (s *postgres) Find(ctx context.Context, id uuid.UUID) (*models.Grant, error) {
	return scanGrant(s.conn.Reader(pgtx.Replica).QueryRow(ctx,
		`SELECT `+columns+` FROM project_folder_grants g WHERE g.id = @id`, pgx.NamedArgs{"id": id}), "Find by id")
}

func grantArgs(g *models.Grant) pgx.NamedArgs {
	r := g.Record()
	return pgx.NamedArgs{"source": r.SourceProjectID, "folder": r.SourceFolderID, "target": r.TargetProjectID}
}

func (s *postgres) Exists(ctx context.Context, g *models.Grant) (bool, error) {
	var exists bool
	// Check the primary so a newly created grant is visible before another insert.
	err := s.conn.Reader(pgtx.Primary).QueryRow(ctx, `SELECT EXISTS (
		SELECT 1 FROM project_folder_grants WHERE "sourceProjectId" = @source AND "sourceFolderId" = @folder AND "targetProjectId" = @target
	)`, grantArgs(g)).Scan(&exists)
	if err != nil {
		return false, errutil.DatabaseErr("Failed to look up project folder grant").WithName("Find one").WithErr(err)
	}
	return exists, nil
}

func (s *postgres) Create(ctx context.Context, g *models.Grant) (*models.Grant, error) {
	return scanGrant(s.conn.Writer().QueryRow(ctx, `INSERT INTO project_folder_grants AS g
		("sourceProjectId", "sourceFolderId", "targetProjectId") VALUES (@source, @folder, @target)
		RETURNING `+columns, grantArgs(g)), "Create")
}

func (s *postgres) Delete(ctx context.Context, id uuid.UUID) (*models.Grant, error) {
	return scanGrant(s.conn.Writer().QueryRow(ctx, `DELETE FROM project_folder_grants g
		WHERE g.id = @id RETURNING `+columns, pgx.NamedArgs{"id": id}), "Delete by id")
}

func (s *postgres) ListOutgoing(ctx context.Context, projectID string) ([]models.Listing, error) {
	return s.list(ctx, projectID, `p.id = g."targetProjectId" WHERE g."sourceProjectId" = @project`)
}

func (s *postgres) ListIncoming(ctx context.Context, projectID string) ([]models.Listing, error) {
	return s.list(ctx, projectID, `p.id = g."sourceProjectId" WHERE g."targetProjectId" = @project`)
}

func (s *postgres) list(ctx context.Context, projectID, otherProject string) ([]models.Listing, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT `+columns+`, f.name, e.name, e.slug, p.name, p.slug,
		(SELECT count(*) FROM secrets_v2 WHERE "folderId" = f.id AND type = 'shared')
		FROM project_folder_grants g JOIN secret_folders f ON f.id = g."sourceFolderId"
		JOIN project_environments e ON e.id = f."envId"
		JOIN projects p ON `+otherProject+` AND p."deleteAfter" IS NULL`, pgx.NamedArgs{"project": projectID})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list project folder grants").WithErr(err)
	}
	result, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (models.Listing, error) {
		var r models.Record
		var l models.Listing
		err := row.Scan(append(recordFields(&r), &l.FolderName, &l.EnvironmentName, &l.EnvironmentSlug,
			&l.OtherProjectName, &l.OtherProjectSlug, &l.SecretCount)...)
		l.Grant = models.Restore(&r)
		return l, err
	})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list project folder grants").WithErr(err)
	}
	return result, nil
}

func (s *postgres) CountUsage(ctx context.Context, in UsageQuery) (models.Usage, error) {
	var usage models.Usage
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, `SELECT
		(SELECT count(*) FROM secret_imports i
		 JOIN secret_folders f ON f.id = i."folderId"
		 JOIN project_environments e ON e.id = f."envId"
		 WHERE e."deleteAfter" IS NULL AND e."projectId" = @target AND i."importEnv" = @envId AND i."importPath" = @path),
		(SELECT count(*) FROM secret_references_v2 r
		 JOIN secrets_v2 s ON s.id = r."secretId"
		 JOIN secret_folders f ON f.id = s."folderId"
		 JOIN project_environments e ON e.id = f."envId"
		 WHERE e."deleteAfter" IS NULL AND e."projectId" = @target AND r."targetProjectSlug" = @slug
		   AND r.environment = @envSlug AND r."secretPath" = @path)`,
		pgx.NamedArgs{"target": in.TargetProjectID, "envId": in.SourceEnvironmentID, "path": in.SourcePath,
			"slug": in.SourceProjectSlug, "envSlug": in.SourceEnvironmentSlug}).Scan(&usage.ImportCount, &usage.ReferenceCount)
	if err != nil {
		return models.Usage{}, errutil.DatabaseErr("Failed to count grant usage").WithName("Count grant usage").WithErr(err)
	}
	return usage, nil
}
