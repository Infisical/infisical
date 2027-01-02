package store

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/secretsmanager/foldercommit/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct {
	conn pgtx.Conn
}

// NewPostgres reads through conn.Reader(pgtx.Primary): commits are written and read back within one
// transaction, and checkpoint decisions must see the commit just made.
func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

func dbErr(msg, op string, err error) error {
	return errutil.DatabaseErr("%s", msg).WithErrf("foldercommit.%s: %w", op, err)
}

// sharedOnly keeps folder resources and shared secret versions, dropping personal overrides.
const sharedOnly = `(v.id IS NULL OR (v.type = 'shared' AND v."userId" IS NULL))`

const commitColumns = `fc.id, fc."commitId", fc."folderId", fc."envId", fc."actorType", fc."actorMetadata", fc.message, fc."createdAt", fc."updatedAt"`

func scanCommit(row pgx.Row) (*models.Commit, error) {
	var c models.Commit
	err := row.Scan(&c.ID, &c.CommitID, &c.FolderID, &c.EnvID, &c.ActorType, &c.ActorMetadata, &c.Message, &c.CreatedAt, &c.UpdatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &c, nil
}

func (s *postgres) FindFolder(ctx context.Context, id uuid.UUID) (*Folder, error) {
	var f Folder
	var reserved *bool
	err := s.conn.Reader(pgtx.Primary).QueryRow(ctx, `SELECT f.id, f."envId", f."parentId", f.name, f."isReserved", e."projectId"
		FROM secret_folders f JOIN project_environments e ON e.id = f."envId" WHERE f.id = @id`, pgx.NamedArgs{"id": id}).
		Scan(&f.ID, &f.EnvID, &f.ParentID, &f.Name, &reserved, &f.ProjectID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, dbErr("Failed to find folder", "FindFolder", err)
	}
	f.IsReserved = reserved != nil && *reserved
	return &f, nil
}

func (s *postgres) EnvFolders(ctx context.Context, envID uuid.UUID) ([]Folder, error) {
	rows, err := s.conn.Reader(pgtx.Primary).Query(ctx, `SELECT f.id, f."envId", f."parentId", f.name, COALESCE(f."isReserved", false), e."projectId"
		FROM secret_folders f JOIN project_environments e ON e.id = f."envId" WHERE f."envId" = @envId ORDER BY f."createdAt", f.id`,
		pgx.NamedArgs{"envId": envID})
	if err != nil {
		return nil, dbErr("Failed to list folders", "EnvFolders", err)
	}
	folders, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (Folder, error) {
		var f Folder
		err := r.Scan(&f.ID, &f.EnvID, &f.ParentID, &f.Name, &f.IsReserved, &f.ProjectID)
		return f, err
	})
	if err != nil {
		return nil, dbErr("Failed to list folders", "EnvFolders", err)
	}
	return folders, nil
}

func (s *postgres) LatestFolderVersionName(ctx context.Context, folderID uuid.UUID) (*string, error) {
	var name string
	err := s.conn.Reader(pgtx.Primary).QueryRow(ctx, `SELECT name FROM secret_folder_versions WHERE "folderId" = @id
		ORDER BY version DESC NULLS LAST, "createdAt" DESC LIMIT 1`, pgx.NamedArgs{"id": folderID}).Scan(&name)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, dbErr("Failed to find folder version", "LatestFolderVersionName", err)
	}
	return &name, nil
}

type actorMetadata struct {
	ID   string `json:"id,omitempty"`
	Name string `json:"name,omitempty"`
}

func (s *postgres) InsertCommit(ctx context.Context, commit NewCommit) (*models.Commit, error) {
	metadata, err := json.Marshal(actorMetadata{ID: commit.Actor.ID, Name: commit.Actor.Name})
	if err != nil {
		return nil, errutil.InternalServer("Failed to create commit").WithErrf("foldercommit.InsertCommit: %w", err)
	}
	c, err := scanCommit(s.conn.Writer().QueryRow(ctx, `INSERT INTO folder_commits AS fc ("actorMetadata", "actorType", message, "folderId", "envId")
		VALUES (@metadata, @actorType, @message, @folderId, @envId) RETURNING `+commitColumns,
		pgx.NamedArgs{"metadata": metadata, "actorType": commit.Actor.Type, "message": commit.Message,
			"folderId": commit.FolderID, "envId": commit.EnvID}))
	if err != nil {
		return nil, dbErr("Failed to create commit", "InsertCommit", err)
	}
	return c, nil
}

func (s *postgres) InsertChanges(ctx context.Context, commitID uuid.UUID, changes []models.Change) error {
	if len(changes) == 0 {
		return nil
	}
	types := make([]string, len(changes))
	updates := make([]bool, len(changes))
	secretVersions := make([]*uuid.UUID, len(changes))
	folderVersions := make([]*uuid.UUID, len(changes))
	for i, c := range changes {
		types[i], updates[i], secretVersions[i], folderVersions[i] = string(c.Type), c.IsUpdate, c.SecretVersionID, c.FolderVersionID
	}
	_, err := s.conn.Writer().Exec(ctx, `INSERT INTO folder_commit_changes ("folderCommitId", "changeType", "isUpdate", "secretVersionId", "folderVersionId")
		SELECT @commitId, t, u, sv, fv FROM unnest(@types::text[], @updates::boolean[], @secretVersions::uuid[], @folderVersions::uuid[]) AS x(t, u, sv, fv)`,
		pgx.NamedArgs{"commitId": commitID, "types": types, "updates": updates, "secretVersions": secretVersions, "folderVersions": folderVersions})
	if err != nil {
		return dbErr("Failed to create commit changes", "InsertChanges", err)
	}
	return nil
}

func (s *postgres) findCommit(ctx context.Context, op, where string, args pgx.NamedArgs) (*models.Commit, error) {
	c, err := scanCommit(s.conn.Reader(pgtx.Primary).QueryRow(ctx, `SELECT `+commitColumns+` FROM folder_commits fc WHERE `+where, args))
	if err != nil {
		return nil, dbErr("Failed to find commit", op, err)
	}
	return c, nil
}

func (s *postgres) FindCommit(ctx context.Context, id uuid.UUID) (*models.Commit, error) {
	return s.findCommit(ctx, "FindCommit", `fc.id = @id`, pgx.NamedArgs{"id": id})
}

const inActiveProjectEnv = ` AND EXISTS (SELECT 1 FROM project_environments e
	WHERE e.id = fc."envId" AND e."deleteAfter" IS NULL AND e."projectId" = @projectId)`

func (s *postgres) FindProjectCommit(ctx context.Context, id uuid.UUID, projectID string) (*models.Commit, error) {
	return s.findCommit(ctx, "FindProjectCommit", `fc.id = @id`+inActiveProjectEnv, pgx.NamedArgs{"id": id, "projectId": projectID})
}

func (s *postgres) LatestProjectCommit(ctx context.Context, folderID uuid.UUID, projectID string) (*models.Commit, error) {
	return s.findCommit(ctx, "LatestProjectCommit", `fc."folderId" = @id`+inActiveProjectEnv+` ORDER BY fc."commitId" DESC LIMIT 1`,
		pgx.NamedArgs{"id": folderID, "projectId": projectID})
}

func (s *postgres) LatestCommit(ctx context.Context, folderID uuid.UUID) (*models.Commit, error) {
	return s.findCommit(ctx, "LatestCommit", `fc."folderId" = @id ORDER BY fc."commitId" DESC LIMIT 1`, pgx.NamedArgs{"id": folderID})
}

func (s *postgres) LatestEnvCommit(ctx context.Context, envID uuid.UUID) (*models.Commit, error) {
	return s.findCommit(ctx, "LatestEnvCommit", `fc."envId" = @id ORDER BY fc."commitId" DESC LIMIT 1`, pgx.NamedArgs{"id": envID})
}

func (s *postgres) LatestCommitsOf(ctx context.Context, folderIDs []uuid.UUID) ([]models.Commit, error) {
	rows, err := s.conn.Reader(pgtx.Primary).Query(ctx, `SELECT DISTINCT ON (fc."folderId") `+commitColumns+`
		FROM folder_commits fc WHERE fc."folderId" = ANY(@ids) ORDER BY fc."folderId", fc."commitId" DESC`, pgx.NamedArgs{"ids": folderIDs})
	if err != nil {
		return nil, dbErr("Failed to find commits", "LatestCommitsOf", err)
	}
	commits, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (models.Commit, error) {
		c, err := scanCommit(r)
		if err != nil || c == nil {
			return models.Commit{}, err
		}
		return *c, nil
	})
	if err != nil {
		return nil, dbErr("Failed to find commits", "LatestCommitsOf", err)
	}
	return commits, nil
}

func (s *postgres) count(ctx context.Context, op, column string, id uuid.UUID, after int64) (int, error) {
	var n int
	if err := s.conn.Reader(pgtx.Primary).QueryRow(ctx, `SELECT COUNT(*) FROM folder_commits WHERE "`+column+`" = @id AND "commitId" > @after`,
		pgx.NamedArgs{"id": id, "after": after}).Scan(&n); err != nil {
		return 0, dbErr("Failed to count commits", op, err)
	}
	return n, nil
}

func (s *postgres) CountCommitsAfter(ctx context.Context, folderID uuid.UUID, commitNumber int64) (int, error) {
	return s.count(ctx, "CountCommitsAfter", "folderId", folderID, commitNumber)
}

func (s *postgres) CountEnvCommitsAfter(ctx context.Context, envID uuid.UUID, commitNumber int64) (int, error) {
	return s.count(ctx, "CountEnvCommitsAfter", "envId", envID, commitNumber)
}

// resourceColumns resolves a change or checkpoint row (aliased c) to the resource version it names.
const resourceColumns = `c."secretVersionId", v."secretId", v.key, v.version, c."folderVersionId", f."folderId", f.name, f.version`

const resourceJoins = `LEFT JOIN secret_versions_v2 v ON v.id = c."secretVersionId"
	LEFT JOIN secret_folder_versions f ON f.id = c."folderVersionId"`

type resourceRow struct {
	secretVersionID, secretID, folderVersionID, folderID *uuid.UUID
	key, folderName                                      *string
	secretVersion, folderVersion                         *int
}

func (r *resourceRow) targets() []any {
	return []any{&r.secretVersionID, &r.secretID, &r.key, &r.secretVersion, &r.folderVersionID, &r.folderID, &r.folderName, &r.folderVersion}
}

// resource mirrors the TS replay, which only counts rows whose version still resolves to a secret or folder.
func (r *resourceRow) resource(fromCheckpoint bool) (models.Resource, bool) {
	switch {
	case r.secretVersionID != nil && r.secretID != nil:
		return models.Resource{Kind: models.ResourceSecret, ID: *r.secretID, VersionID: *r.secretVersionID,
			Name: deref(r.key), Version: derefInt(r.secretVersion), VersionIsText: fromCheckpoint}, true
	case r.folderVersionID != nil && r.folderID != nil:
		return models.Resource{Kind: models.ResourceFolder, ID: *r.folderID, VersionID: *r.folderVersionID,
			Name: deref(r.folderName), Version: derefInt(r.folderVersion), VersionIsText: fromCheckpoint}, true
	}
	return models.Resource{}, false
}

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

func derefInt(i *int) int {
	if i == nil {
		return 0
	}
	return *i
}

func (s *postgres) ReplayChanges(ctx context.Context, folderID uuid.UUID, after, upTo int64) ([][]models.ResourceChange, error) {
	rows, err := s.conn.Reader(pgtx.Primary).Query(ctx, `SELECT fc."commitId", c."changeType", `+resourceColumns+`
		FROM folder_commits fc JOIN folder_commit_changes c ON c."folderCommitId" = fc.id `+resourceJoins+`
		WHERE fc."folderId" = @folderId AND fc."commitId" > @after AND fc."commitId" <= @upTo AND `+sharedOnly+`
		ORDER BY fc."commitId"`, pgx.NamedArgs{"folderId": folderID, "after": after, "upTo": upTo})
	if err != nil {
		return nil, dbErr("Failed to find commits", "ReplayChanges", err)
	}
	var out [][]models.ResourceChange
	var number, last int64 = 0, -1
	var changeType string
	var r resourceRow
	if _, err := pgx.ForEachRow(rows, append([]any{&number, &changeType}, r.targets()...), func() error {
		if number != last {
			out = append(out, nil)
			last = number
		}
		if res, ok := r.resource(false); ok {
			out[len(out)-1] = append(out[len(out)-1], models.ResourceChange{Type: models.ChangeType(changeType), Resource: res})
		}
		return nil
	}); err != nil {
		return nil, dbErr("Failed to find commits", "ReplayChanges", err)
	}
	return out, nil
}

func (s *postgres) CurrentResources(ctx context.Context, folderID uuid.UUID) ([]CurrentResource, error) {
	rows, err := s.conn.Reader(pgtx.Primary).Query(ctx, `SELECT DISTINCT ON (fv."folderId") fv.id, NULL::uuid
		FROM secret_folder_versions fv JOIN secret_folders sf ON sf.id = fv."folderId"
		WHERE sf."parentId" = @folderId ORDER BY fv."folderId", fv.version DESC NULLS LAST`, pgx.NamedArgs{"folderId": folderID})
	if err != nil {
		return nil, dbErr("Failed to find folder resources", "CurrentResources", err)
	}
	folders, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (CurrentResource, error) {
		var c CurrentResource
		err := r.Scan(&c.FolderVersionID, &c.SecretVersionID)
		return c, err
	})
	if err != nil {
		return nil, dbErr("Failed to find folder resources", "CurrentResources", err)
	}
	rows, err = s.conn.Reader(pgtx.Primary).Query(ctx, `SELECT DISTINCT ON (v."secretId") v.id
		FROM secret_versions_v2 v JOIN secrets_v2 s ON s.id = v."secretId"
		WHERE v."folderId" = @folderId AND v.type = 'shared' AND v."userId" IS NULL
		ORDER BY v."secretId", v.version DESC`, pgx.NamedArgs{"folderId": folderID})
	if err != nil {
		return nil, dbErr("Failed to find folder resources", "CurrentResources", err)
	}
	secrets, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (CurrentResource, error) {
		var id uuid.UUID
		err := r.Scan(&id)
		return CurrentResource{SecretVersionID: &id}, err
	})
	if err != nil {
		return nil, dbErr("Failed to find folder resources", "CurrentResources", err)
	}
	return append(folders, secrets...), nil
}

func (s *postgres) checkpoint(ctx context.Context, op, query string, args pgx.NamedArgs) (*Checkpoint, error) {
	var c Checkpoint
	err := s.conn.Reader(pgtx.Primary).QueryRow(ctx, query, args).Scan(&c.ID, &c.FolderCommitID, &c.CommitNumber)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, dbErr("Failed to find checkpoint", op, err)
	}
	return &c, nil
}

func (s *postgres) LatestCheckpoint(ctx context.Context, folderID uuid.UUID) (*Checkpoint, error) {
	return s.checkpoint(ctx, "LatestCheckpoint", `SELECT cp.id, cp."folderCommitId", fc."commitId"
		FROM folder_checkpoints cp JOIN folder_commits fc ON fc.id = cp."folderCommitId"
		WHERE fc."folderId" = @folderId ORDER BY cp."createdAt" DESC LIMIT 1`, pgx.NamedArgs{"folderId": folderID})
}

func (s *postgres) NearestCheckpoint(ctx context.Context, folderID uuid.UUID, commitNumber int64) (*Checkpoint, error) {
	return s.checkpoint(ctx, "NearestCheckpoint", `SELECT cp.id, cp."folderCommitId", fc."commitId"
		FROM folder_checkpoints cp JOIN folder_commits fc ON fc.id = cp."folderCommitId"
		WHERE fc."folderId" = @folderId AND fc."commitId" <= @number ORDER BY fc."commitId" DESC LIMIT 1`,
		pgx.NamedArgs{"folderId": folderID, "number": commitNumber})
}

func (s *postgres) CheckpointResources(ctx context.Context, checkpointID uuid.UUID) ([]models.Resource, error) {
	rows, err := s.conn.Reader(pgtx.Primary).Query(ctx, `SELECT `+resourceColumns+`
		FROM folder_checkpoint_resources c `+resourceJoins+`
		WHERE c."folderCheckpointId" = @id AND `+sharedOnly+` ORDER BY c."createdAt", c.id`, pgx.NamedArgs{"id": checkpointID})
	if err != nil {
		return nil, dbErr("Failed to find checkpoint resources", "CheckpointResources", err)
	}
	var out []models.Resource
	var r resourceRow
	if _, err := pgx.ForEachRow(rows, r.targets(), func() error {
		if res, ok := r.resource(true); ok {
			out = append(out, res)
		}
		return nil
	}); err != nil {
		return nil, dbErr("Failed to find checkpoint resources", "CheckpointResources", err)
	}
	return out, nil
}

func (s *postgres) InsertCheckpoint(ctx context.Context, commitID uuid.UUID, resources []CurrentResource) error {
	var id uuid.UUID
	if err := s.conn.Writer().QueryRow(ctx, `INSERT INTO folder_checkpoints ("folderCommitId") VALUES (@commitId) RETURNING id`,
		pgx.NamedArgs{"commitId": commitID}).Scan(&id); err != nil {
		return dbErr("Failed to create checkpoint", "InsertCheckpoint", err)
	}
	if len(resources) == 0 {
		return nil
	}
	secretVersions := make([]*uuid.UUID, len(resources))
	folderVersions := make([]*uuid.UUID, len(resources))
	for i, r := range resources {
		secretVersions[i], folderVersions[i] = r.SecretVersionID, r.FolderVersionID
	}
	if _, err := s.conn.Writer().Exec(ctx, `INSERT INTO folder_checkpoint_resources ("folderCheckpointId", "secretVersionId", "folderVersionId")
		SELECT @id, sv, fv FROM unnest(@secretVersions::uuid[], @folderVersions::uuid[]) AS x(sv, fv)`,
		pgx.NamedArgs{"id": id, "secretVersions": secretVersions, "folderVersions": folderVersions}); err != nil {
		return dbErr("Failed to create checkpoint", "InsertCheckpoint", err)
	}
	return nil
}

func (s *postgres) LatestTreeCheckpoint(ctx context.Context, envID uuid.UUID) (*Checkpoint, error) {
	return s.checkpoint(ctx, "LatestTreeCheckpoint", `SELECT cp.id, cp."folderCommitId", fc."commitId"
		FROM folder_tree_checkpoints cp JOIN folder_commits fc ON fc.id = cp."folderCommitId"
		WHERE fc."envId" = @envId ORDER BY cp."createdAt" DESC LIMIT 1`, pgx.NamedArgs{"envId": envID})
}

func (s *postgres) InsertTreeCheckpoint(ctx context.Context, commitID uuid.UUID, entries []TreeEntry) error {
	var id uuid.UUID
	if err := s.conn.Writer().QueryRow(ctx, `INSERT INTO folder_tree_checkpoints ("folderCommitId") VALUES (@commitId) RETURNING id`,
		pgx.NamedArgs{"commitId": commitID}).Scan(&id); err != nil {
		return dbErr("Failed to create tree checkpoint", "InsertTreeCheckpoint", err)
	}
	if len(entries) == 0 {
		return nil
	}
	folders := make([]uuid.UUID, len(entries))
	commits := make([]uuid.UUID, len(entries))
	for i, e := range entries {
		folders[i], commits[i] = e.FolderID, e.FolderCommitID
	}
	if _, err := s.conn.Writer().Exec(ctx, `INSERT INTO folder_tree_checkpoint_resources ("folderTreeCheckpointId", "folderId", "folderCommitId")
		SELECT @id, f, c FROM unnest(@folders::uuid[], @commits::uuid[]) AS x(f, c)`,
		pgx.NamedArgs{"id": id, "folders": folders, "commits": commits}); err != nil {
		return dbErr("Failed to create tree checkpoint", "InsertTreeCheckpoint", err)
	}
	return nil
}

func (s *postgres) secretVersion(ctx context.Context, where string, args pgx.NamedArgs) (*SecretVersion, error) {
	var v SecretVersion
	err := s.conn.Reader(pgtx.Primary).QueryRow(ctx, `SELECT v.id, v."secretId", v.version, v.key, v."encryptedValue", v."encryptedComment",
		v."skipMultilineEncoding", v.metadata,
		COALESCE(ARRAY(SELECT t."secret_tagsId" FROM secret_version_v2_tag_junction t WHERE t."secret_versions_v2Id" = v.id), '{}')
		FROM secret_versions_v2 v WHERE `+where+` LIMIT 1`, args).
		Scan(&v.ID, &v.SecretID, &v.Version, &v.Key, &v.EncryptedValue, &v.EncryptedComment, &v.SkipMultiline, &v.Metadata, &v.TagIDs)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &v, nil
}

func (s *postgres) SecretVersionAndPrevious(ctx context.Context, versionID uuid.UUID) (*SecretVersion, *SecretVersion, error) {
	current, err := s.secretVersion(ctx, `v.id = @id`, pgx.NamedArgs{"id": versionID})
	if err != nil || current == nil {
		if err != nil {
			err = dbErr("Failed to find secret version", "SecretVersionAndPrevious", err)
		}
		return nil, nil, err
	}
	previous, err := s.secretVersion(ctx, `v."secretId" = @secretId AND v.version = @version`,
		pgx.NamedArgs{"secretId": current.SecretID, "version": current.Version - 1})
	if err != nil {
		return nil, nil, dbErr("Failed to find secret version", "SecretVersionAndPrevious", err)
	}
	return current, previous, nil
}
