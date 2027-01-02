package store

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/secretsmanager/secretfolder/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct {
	conn pgtx.Conn
}

func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

const columns = `f.id, f.name, f.version, f."createdAt", f."updatedAt", f."envId", f."parentId", f."isReserved", f.description, f."lastSecretModified"`

type row struct {
	ID                 uuid.UUID
	Name               string
	Version            *int
	CreatedAt          time.Time
	UpdatedAt          time.Time
	EnvID              uuid.UUID
	ParentID           *uuid.UUID
	IsReserved         *bool
	Description        *string
	LastSecretModified *time.Time
}

func (r row) folder() *models.Folder {
	return models.Restore(models.Record{
		ID: r.ID, Name: r.Name, Version: r.Version, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt, EnvID: r.EnvID,
		ParentID: r.ParentID, IsReserved: r.IsReserved, Description: r.Description, LastSecretModified: r.LastSecretModified,
	})
}

func scanRow(s pgx.Row) (*models.Folder, error) {
	var r row
	if err := s.Scan(&r.ID, &r.Name, &r.Version, &r.CreatedAt, &r.UpdatedAt, &r.EnvID, &r.ParentID, &r.IsReserved, &r.Description, &r.LastSecretModified); err != nil {
		return nil, err
	}
	return r.folder(), nil
}

func (s *postgres) one(ctx context.Context, q pgxQuerier, name, sql string, args pgx.NamedArgs) (*models.Folder, error) {
	f, err := scanRow(q.QueryRow(ctx, sql, args))
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find folder").WithErrf("secretfolder.%s: %w", name, err)
	}
	return f, nil
}

type pgxQuerier interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

func (s *postgres) many(ctx context.Context, q pgxQuerier, name, sql string, args pgx.NamedArgs) ([]*models.Folder, error) {
	rows, err := q.Query(ctx, sql, args)
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list folders").WithErrf("secretfolder.%s: %w", name, err)
	}
	defer rows.Close()
	out := []*models.Folder{}
	for rows.Next() {
		f, err := scanRow(rows)
		if err != nil {
			return nil, errutil.DatabaseErr("Failed to list folders").WithErrf("secretfolder.%s: %w", name, err)
		}
		out = append(out, f)
	}
	if err := rows.Err(); err != nil {
		return nil, errutil.DatabaseErr("Failed to list folders").WithErrf("secretfolder.%s: %w", name, err)
	}
	return out, nil
}

func (s *postgres) ListByEnv(ctx context.Context, envID uuid.UUID) ([]*models.Folder, error) {
	return s.many(ctx, s.conn.Reader(pgtx.Replica), "ListByEnv",
		`SELECT `+columns+` FROM secret_folders f WHERE f."envId" = @envId`, pgx.NamedArgs{"envId": envID})
}

func (s *postgres) FindByID(ctx context.Context, id uuid.UUID) (*models.Folder, error) {
	return s.one(ctx, s.conn.Reader(pgtx.Replica), "FindByID", `SELECT `+columns+` FROM secret_folders f
		JOIN project_environments e ON e.id = f."envId"
		WHERE f.id = @id AND e."deleteAfter" IS NULL`, pgx.NamedArgs{"id": id})
}

func (s *postgres) FindChildByName(ctx context.Context, envID, parentID uuid.UUID, name string, includeReserved bool) (*models.Folder, error) {
	return s.one(ctx, s.conn.Reader(pgtx.Replica), "FindChildByName", `SELECT `+columns+` FROM secret_folders f
		WHERE f."envId" = @envId AND f."parentId" = @parentId AND f.name = @name
		AND (@includeReserved OR f."isReserved" = false) LIMIT 1`,
		pgx.NamedArgs{"envId": envID, "parentId": parentID, "name": name, "includeReserved": includeReserved})
}

func (s *postgres) FindChildByID(ctx context.Context, envID, parentID, id uuid.UUID) (*models.Folder, error) {
	return s.one(ctx, s.conn.Reader(pgtx.Replica), "FindChildByID", `SELECT `+columns+` FROM secret_folders f
		WHERE f."envId" = @envId AND f."parentId" = @parentId AND f.id = @id AND f."isReserved" = false`,
		pgx.NamedArgs{"envId": envID, "parentId": parentID, "id": id})
}

func (s *postgres) ListChildren(ctx context.Context, envID, parentID uuid.UUID, descending bool) ([]*models.Folder, error) {
	order := "ASC"
	if descending {
		order = "DESC"
	}
	return s.many(ctx, s.conn.Reader(pgtx.Replica), "ListChildren", `SELECT `+columns+` FROM secret_folders f
		WHERE f."envId" = @envId AND f."parentId" = @parentId AND f."isReserved" = false
		ORDER BY f.name COLLATE "en-x-icu" `+order, pgx.NamedArgs{"envId": envID, "parentId": parentID})
}

func (s *postgres) HasChildren(ctx context.Context, folderID uuid.UUID) (bool, error) {
	var exists bool
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM secret_folders WHERE "parentId" = @id)`,
		pgx.NamedArgs{"id": folderID}).Scan(&exists)
	if err != nil {
		return false, errutil.DatabaseErr("Failed to find folder").WithErrf("secretfolder.HasChildren: %w", err)
	}
	return exists, nil
}

func (s *postgres) CountByEnv(ctx context.Context, envID uuid.UUID) (int, error) {
	var n int
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, `SELECT count(*) FROM secret_folders
		WHERE "envId" = @envId AND "parentId" IS NOT NULL AND ("isReserved" = false OR "isReserved" IS NULL)`,
		pgx.NamedArgs{"envId": envID}).Scan(&n)
	if err != nil {
		return 0, errutil.DatabaseErr("Failed to count folders").WithErrf("secretfolder.CountByEnv: %w", err)
	}
	return n, nil
}

func (s *postgres) Create(ctx context.Context, folder *models.Folder) (*models.Folder, error) {
	r := folder.Record()
	return s.one(ctx, s.conn.Writer(), "Create", `INSERT INTO secret_folders AS f (id, name, version, "envId", "parentId", "isReserved", description)
		VALUES (@id, @name, @version, @envId, @parentId, @isReserved, @description) RETURNING `+columns,
		pgx.NamedArgs{"id": r.ID, "name": r.Name, "version": r.Version, "envId": r.EnvID, "parentId": r.ParentID,
			"isReserved": r.IsReserved, "description": r.Description})
}

func (s *postgres) Save(ctx context.Context, folder *models.Folder) (*models.Folder, error) {
	r := folder.Record()
	return s.one(ctx, s.conn.Writer(), "Save", `UPDATE secret_folders AS f SET name = @name, description = @description,
		version = f.version + 1 WHERE f.id = @id RETURNING `+columns,
		pgx.NamedArgs{"id": r.ID, "name": r.Name, "description": r.Description})
}

func (s *postgres) Delete(ctx context.Context, id uuid.UUID) (*models.Folder, error) {
	return s.one(ctx, s.conn.Writer(), "Delete", `DELETE FROM secret_folders AS f WHERE f.id = @id RETURNING `+columns,
		pgx.NamedArgs{"id": id})
}

func (s *postgres) CreateVersion(ctx context.Context, folder *models.Folder) (uuid.UUID, error) {
	r := folder.Record()
	var id uuid.UUID
	err := s.conn.Writer().QueryRow(ctx, `INSERT INTO secret_folder_versions (name, version, "envId", "folderId", description)
		VALUES (@name, @version, @envId, @folderId, @description) RETURNING id`,
		pgx.NamedArgs{"name": r.Name, "version": r.Version, "envId": r.EnvID, "folderId": r.ID, "description": r.Description}).Scan(&id)
	if err != nil {
		return uuid.Nil, errutil.DatabaseErr("Failed to create folder version").WithErrf("secretfolder.CreateVersion: %w", err)
	}
	return id, nil
}

func (s *postgres) LatestVersionID(ctx context.Context, folderID uuid.UUID) (*uuid.UUID, error) {
	var id uuid.UUID
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, `SELECT id FROM secret_folder_versions WHERE "folderId" = @folderId
		ORDER BY version DESC NULLS LAST, "createdAt" DESC LIMIT 1`, pgx.NamedArgs{"folderId": folderID}).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find folder version").WithErrf("secretfolder.LatestVersionID: %w", err)
	}
	return &id, nil
}

type commitActorMetadata struct {
	ID   string `json:"id"`
	Name string `json:"name,omitempty"`
}

func (s *postgres) CreateCommit(ctx context.Context, commit models.Commit) (uuid.UUID, error) {
	metadata, err := json.Marshal(commitActorMetadata{ID: commit.Actor.ID, Name: commit.Actor.Name})
	if err != nil {
		return uuid.Nil, errutil.InternalServer("Failed to create commit").WithErrf("secretfolder.CreateCommit: %w", err)
	}
	var id uuid.UUID
	err = s.conn.Writer().QueryRow(ctx, `INSERT INTO folder_commits ("actorMetadata", "actorType", message, "folderId", "envId")
		VALUES (@metadata, @actorType, @message, @folderId, @envId) RETURNING id`,
		pgx.NamedArgs{"metadata": metadata, "actorType": commit.Actor.Type, "message": commit.Message,
			"folderId": commit.FolderID, "envId": commit.EnvID}).Scan(&id)
	if err != nil {
		return uuid.Nil, errutil.DatabaseErr("Failed to create commit").WithErrf("secretfolder.CreateCommit: %w", err)
	}
	for _, c := range commit.Changes {
		if _, err := s.conn.Writer().Exec(ctx, `INSERT INTO folder_commit_changes ("folderCommitId", "changeType", "folderVersionId", "isUpdate")
			VALUES (@commitId, @changeType, @folderVersionId, @isUpdate)`,
			pgx.NamedArgs{"commitId": id, "changeType": string(c.Type), "folderVersionId": c.FolderVersionID, "isUpdate": c.IsUpdate}); err != nil {
			return uuid.Nil, errutil.DatabaseErr("Failed to create commit").WithErrf("secretfolder.CreateCommit: %w", err)
		}
	}
	return id, nil
}

func (s *postgres) LockForUpdate(ctx context.Context, ids []uuid.UUID) error {
	if len(ids) == 0 {
		return nil
	}
	if _, err := s.conn.Writer().Exec(ctx, `SELECT id FROM secret_folders WHERE id = ANY(@ids) ORDER BY id FOR UPDATE`,
		pgx.NamedArgs{"ids": ids}); err != nil {
		return errutil.DatabaseErr("Failed to lock folders").WithErrf("secretfolder.LockForUpdate: %w", err)
	}
	return nil
}

func (s *postgres) LockEnvironmentCreation(ctx context.Context, envID uuid.UUID) error {
	if err := s.conn.Lock(ctx, "create-folder-lock-"+envID.String()); err != nil {
		return errutil.DatabaseErr("Failed to lock environment").WithErrf("secretfolder.LockEnvironmentCreation: %w", err)
	}
	return nil
}
