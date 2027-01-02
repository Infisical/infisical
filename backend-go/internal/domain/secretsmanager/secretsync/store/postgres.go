package store

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct {
	conn pgtx.Conn
}

// NewPostgres returns the Store backed by the secret_syncs table.
func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

// selectSyncs joins what the API shows with a sync. The folder path is rebuilt by walking up to
// the root folder, whose own name does not appear in the path.
const selectSyncs = `
SELECT s.id, s.name, s.description, s.destination, s."isAutoSyncEnabled", s.version,
	s."destinationConfig", s."syncOptions", s."projectId", s."folderId", s."connectionId",
	s."createdAt", s."updatedAt", s."syncStatus", s."lastSyncJobId", s."lastSyncMessage", s."lastSyncedAt",
	s."importStatus", s."lastImportJobId", s."lastImportMessage", s."lastImportedAt",
	s."removeStatus", s."lastRemoveJobId", s."lastRemoveMessage", s."lastRemovedAt",
	s."lastSyncResult", s."includeAllSubFolders",
	c.name AS "connectionName", c.app AS "connectionApp", c."orgId" AS "connectionOrgId",
	e.id AS "envId", e.name AS "envName", e.slug AS "envSlug",
	(WITH RECURSIVE up AS (
		SELECT f.id, f.name, f."parentId", 0 AS depth FROM secret_folders f WHERE f.id = s."folderId"
		UNION ALL
		SELECT p.id, p.name, p."parentId", up.depth + 1 FROM secret_folders p JOIN up ON p.id = up."parentId"
	) SELECT COALESCE(NULLIF('/' || string_agg(name, '/' ORDER BY depth DESC) FILTER (WHERE "parentId" IS NOT NULL), '/'), '/') FROM up
	) AS "folderPath"
FROM secret_syncs s
JOIN projects p ON p.id = s."projectId" AND p."deleteAfter" IS NULL
JOIN app_connections c ON c.id = s."connectionId"
LEFT JOIN secret_folders f ON f.id = s."folderId"
LEFT JOIN project_environments e ON e.id = f."envId" AND e."deleteAfter" IS NULL`

type row struct {
	ID                   uuid.UUID      `db:"id"`
	Name                 string         `db:"name"`
	Description          *string        `db:"description"`
	Destination          string         `db:"destination"`
	IsAutoSyncEnabled    bool           `db:"isAutoSyncEnabled"`
	Version              int            `db:"version"`
	DestinationConfig    map[string]any `db:"destinationConfig"`
	SyncOptions          map[string]any `db:"syncOptions"`
	ProjectID            string         `db:"projectId"`
	FolderID             *uuid.UUID     `db:"folderId"`
	ConnectionID         uuid.UUID      `db:"connectionId"`
	CreatedAt            time.Time      `db:"createdAt"`
	UpdatedAt            time.Time      `db:"updatedAt"`
	SyncStatus           *string        `db:"syncStatus"`
	LastSyncJobID        *string        `db:"lastSyncJobId"`
	LastSyncMessage      *string        `db:"lastSyncMessage"`
	LastSyncedAt         *time.Time     `db:"lastSyncedAt"`
	ImportStatus         *string        `db:"importStatus"`
	LastImportJobID      *string        `db:"lastImportJobId"`
	LastImportMessage    *string        `db:"lastImportMessage"`
	LastImportedAt       *time.Time     `db:"lastImportedAt"`
	RemoveStatus         *string        `db:"removeStatus"`
	LastRemoveJobID      *string        `db:"lastRemoveJobId"`
	LastRemoveMessage    *string        `db:"lastRemoveMessage"`
	LastRemovedAt        *time.Time     `db:"lastRemovedAt"`
	LastSyncResult       *string        `db:"lastSyncResult"`
	IncludeAllSubFolders bool           `db:"includeAllSubFolders"`
	ConnectionName       string         `db:"connectionName"`
	ConnectionApp        string         `db:"connectionApp"`
	ConnectionOrgID      uuid.UUID      `db:"connectionOrgId"`
	EnvID                *uuid.UUID     `db:"envId"`
	EnvName              *string        `db:"envName"`
	EnvSlug              *string        `db:"envSlug"`
	FolderPath           *string        `db:"folderPath"`
}

func status(s *string) *models.Status {
	if s == nil {
		return nil
	}
	st := models.Status(*s)
	return &st
}

func statusText(s *models.Status) *string {
	if s == nil {
		return nil
	}
	t := string(*s)
	return &t
}

func (r *row) model() *models.SecretSync {
	rec := models.Record{
		ID: r.ID, Name: r.Name, Description: r.Description, Destination: models.Destination(r.Destination),
		IsAutoSyncEnabled: r.IsAutoSyncEnabled, Version: r.Version, DestinationConfig: r.DestinationConfig,
		SyncOptions: r.SyncOptions, ProjectID: r.ProjectID, FolderID: r.FolderID, ConnectionID: r.ConnectionID,
		CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt,
		Sync:                 models.JobState{Status: status(r.SyncStatus), JobID: r.LastSyncJobID, Message: r.LastSyncMessage, At: r.LastSyncedAt},
		Import:               models.JobState{Status: status(r.ImportStatus), JobID: r.LastImportJobID, Message: r.LastImportMessage, At: r.LastImportedAt},
		Remove:               models.JobState{Status: status(r.RemoveStatus), JobID: r.LastRemoveJobID, Message: r.LastRemoveMessage, At: r.LastRemovedAt},
		LastSyncResult:       r.LastSyncResult,
		IncludeAllSubFolders: r.IncludeAllSubFolders,
		Connection:           models.Connection{ID: r.ConnectionID, Name: r.ConnectionName, App: r.ConnectionApp, OrgID: r.ConnectionOrgID},
	}
	if r.EnvID != nil {
		rec.Environment = &models.Environment{ID: *r.EnvID, Name: *r.EnvName, Slug: *r.EnvSlug}
	}
	if r.FolderID != nil && r.FolderPath != nil {
		rec.Folder = &models.Folder{ID: *r.FolderID, Path: *r.FolderPath}
	}
	return models.Restore(rec)
}

func dbErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to query secret syncs").WithErrf("%s: %w", op, err)
}

func (s *postgres) one(ctx context.Context, q pg.Querier, where string, args pgx.NamedArgs, op string) (*models.SecretSync, error) {
	rows, err := q.Query(ctx, selectSyncs+" WHERE "+where, args)
	if err != nil {
		return nil, dbErr(op, err)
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

func (s *postgres) many(ctx context.Context, where string, args pgx.NamedArgs, op string) ([]*models.SecretSync, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, selectSyncs+" WHERE "+where+` ORDER BY s."createdAt" DESC`, args)
	if err != nil {
		return nil, dbErr(op, err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[row])
	if err != nil {
		return nil, dbErr(op, err)
	}
	out := make([]*models.SecretSync, len(found))
	for i := range found {
		out[i] = found[i].model()
	}
	return out, nil
}

func isNameTaken(err error) bool {
	var pgErr *pgconn.PgError
	return errors.As(err, &pgErr) && pgErr.Code == "23505" && pgErr.ConstraintName == "secret_syncs_projectid_name_unique"
}

func writeArgs(rec models.Record) pgx.NamedArgs {
	return pgx.NamedArgs{
		"id": rec.ID, "name": rec.Name, "description": rec.Description, "destination": string(rec.Destination),
		"isAutoSyncEnabled": rec.IsAutoSyncEnabled, "destinationConfig": rec.DestinationConfig,
		"syncOptions": rec.SyncOptions, "projectId": rec.ProjectID, "folderId": rec.FolderID,
		"connectionId": rec.ConnectionID, "includeAllSubFolders": rec.IncludeAllSubFolders,
		"syncStatus": statusText(rec.Sync.Status), "lastSyncJobId": rec.Sync.JobID, "lastSyncMessage": rec.Sync.Message, "lastSyncedAt": rec.Sync.At,
		"importStatus": statusText(rec.Import.Status), "lastImportJobId": rec.Import.JobID, "lastImportMessage": rec.Import.Message, "lastImportedAt": rec.Import.At,
		"removeStatus": statusText(rec.Remove.Status), "lastRemoveJobId": rec.Remove.JobID, "lastRemoveMessage": rec.Remove.Message, "lastRemovedAt": rec.Remove.At,
		"lastSyncResult": rec.LastSyncResult,
	}
}

func (s *postgres) Create(ctx context.Context, sync *models.SecretSync) (*models.SecretSync, error) {
	args := writeArgs(sync.Record())
	_, err := s.conn.Writer().Exec(ctx, `
		INSERT INTO secret_syncs (id, name, description, destination, "isAutoSyncEnabled", "destinationConfig",
			"syncOptions", "projectId", "folderId", "connectionId", "includeAllSubFolders", "syncStatus")
		VALUES (@id, @name, @description, @destination, @isAutoSyncEnabled, @destinationConfig,
			@syncOptions, @projectId, @folderId, @connectionId, @includeAllSubFolders, @syncStatus)`, args)
	if isNameTaken(err) {
		return nil, ErrNameTaken
	}
	if err != nil {
		return nil, dbErr("secretsync.Create", err)
	}
	// The primary: the row was just written.
	return s.one(ctx, s.conn.Reader(pgtx.Primary), "s.id = @id", pgx.NamedArgs{"id": args["id"]}, "secretsync.Create")
}

func (s *postgres) Save(ctx context.Context, sync *models.SecretSync) (*models.SecretSync, error) {
	args := writeArgs(sync.Record())
	_, err := s.conn.Writer().Exec(ctx, `
		UPDATE secret_syncs SET name = @name, description = @description, "isAutoSyncEnabled" = @isAutoSyncEnabled,
			"destinationConfig" = @destinationConfig, "syncOptions" = @syncOptions, "folderId" = @folderId,
			"connectionId" = @connectionId, "includeAllSubFolders" = @includeAllSubFolders,
			"syncStatus" = @syncStatus, "lastSyncJobId" = @lastSyncJobId, "lastSyncMessage" = @lastSyncMessage, "lastSyncedAt" = @lastSyncedAt,
			"importStatus" = @importStatus, "lastImportJobId" = @lastImportJobId, "lastImportMessage" = @lastImportMessage, "lastImportedAt" = @lastImportedAt,
			"removeStatus" = @removeStatus, "lastRemoveJobId" = @lastRemoveJobId, "lastRemoveMessage" = @lastRemoveMessage, "lastRemovedAt" = @lastRemovedAt,
			"lastSyncResult" = @lastSyncResult
		WHERE id = @id`, args)
	if isNameTaken(err) {
		return nil, ErrNameTaken
	}
	if err != nil {
		return nil, dbErr("secretsync.Save", err)
	}
	// The primary: the row was just written.
	return s.one(ctx, s.conn.Reader(pgtx.Primary), "s.id = @id", pgx.NamedArgs{"id": args["id"]}, "secretsync.Save")
}

var jobColumns = map[models.JobKind]string{
	models.JobSync: `"syncStatus" = @syncStatus, "lastSyncJobId" = @lastSyncJobId, "lastSyncMessage" = @lastSyncMessage,
		"lastSyncedAt" = @lastSyncedAt, "lastSyncResult" = @lastSyncResult`,
	models.JobImport: `"importStatus" = @importStatus, "lastImportJobId" = @lastImportJobId,
		"lastImportMessage" = @lastImportMessage, "lastImportedAt" = @lastImportedAt`,
	models.JobRemove: `"removeStatus" = @removeStatus, "lastRemoveJobId" = @lastRemoveJobId,
		"lastRemoveMessage" = @lastRemoveMessage, "lastRemovedAt" = @lastRemovedAt`,
}

func (s *postgres) SaveJob(ctx context.Context, sync *models.SecretSync, kind models.JobKind) (*models.SecretSync, error) {
	columns, ok := jobColumns[kind]
	if !ok {
		return nil, fmt.Errorf("secretsync.SaveJob: unknown job kind %q", kind)
	}
	args := writeArgs(sync.Record())
	if _, err := s.conn.Writer().Exec(ctx, `UPDATE secret_syncs SET `+columns+` WHERE id = @id`, args); err != nil {
		return nil, dbErr("secretsync.SaveJob", err)
	}
	return s.one(ctx, s.conn.Reader(pgtx.Primary), "s.id = @id", pgx.NamedArgs{"id": args["id"]}, "secretsync.SaveJob")
}

func (s *postgres) FindByID(ctx context.Context, id uuid.UUID) (*models.SecretSync, error) {
	// The primary: a lagging replica must not turn an existing sync into a 404 before a write.
	return s.one(ctx, s.conn.Reader(pgtx.Primary), "s.id = @id", pgx.NamedArgs{"id": id}, "secretsync.FindByID")
}

func (s *postgres) FindByName(ctx context.Context, projectID, name string) (*models.SecretSync, error) {
	return s.one(ctx, s.conn.Reader(pgtx.Replica), `s."projectId" = @projectId AND s.name = @name`,
		pgx.NamedArgs{"projectId": projectID, "name": name}, "secretsync.FindByName")
}

func (s *postgres) List(ctx context.Context, f Filter) ([]*models.SecretSync, error) {
	where := "TRUE"
	args := pgx.NamedArgs{}
	if f.ProjectID != "" {
		where += ` AND s."projectId" = @projectId`
		args["projectId"] = f.ProjectID
	}
	if f.Destination != "" {
		where += ` AND s.destination = @destination`
		args["destination"] = string(f.Destination)
	}
	if f.FolderIDs != nil {
		where += ` AND s."folderId" = ANY(@folderIds)`
		args["folderIds"] = f.FolderIDs
	}
	return s.many(ctx, where, args, "secretsync.List")
}

func (s *postgres) ListByDestinationAndOrg(ctx context.Context, destination models.Destination, orgID uuid.UUID) ([]*models.SecretSync, error) {
	return s.many(ctx, `s.destination = @destination AND p."orgId" = @orgId`,
		pgx.NamedArgs{"destination": string(destination), "orgId": orgID}, "secretsync.ListByDestinationAndOrg")
}

func (s *postgres) Delete(ctx context.Context, id uuid.UUID) error {
	if _, err := s.conn.Writer().Exec(ctx, `DELETE FROM secret_syncs WHERE id = @id`, pgx.NamedArgs{"id": id}); err != nil {
		return dbErr("secretsync.Delete", err)
	}
	return nil
}

func (s *postgres) count(ctx context.Context, q pg.Querier, query string, args pgx.NamedArgs, op string) (int, error) {
	var n int
	if err := q.QueryRow(ctx, query, args).Scan(&n); err != nil {
		return 0, dbErr(op, err)
	}
	return n, nil
}

func (s *postgres) CountByOrg(ctx context.Context, orgID uuid.UUID) (int, error) {
	return s.count(ctx, s.conn.Reader(pgtx.Replica), `
		SELECT count(*) FROM secret_syncs s JOIN projects p ON p.id = s."projectId" WHERE p."orgId" = @orgId`,
		pgx.NamedArgs{"orgId": orgID}, "secretsync.CountByOrg")
}

func (s *postgres) CountByProject(ctx context.Context, projectID string) (int, error) {
	return s.count(ctx, s.conn.Reader(pgtx.Primary), `SELECT count(*) FROM secret_syncs WHERE "projectId" = @projectId`,
		pgx.NamedArgs{"projectId": projectID}, "secretsync.CountByProject")
}
