package store

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/secretsmanager/pit/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const inActiveProjectEnv = `EXISTS (SELECT 1 FROM project_environments e
	WHERE e.id = fc."envId" AND e."deleteAfter" IS NULL AND e."projectId" = @projectId)`

func (s *postgres) FindCommit(ctx context.Context, id uuid.UUID, projectID string) (*models.Commit, error) {
	var c models.Commit
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, `SELECT fc.id, fc."commitId", fc."folderId", fc."envId", fc."actorType",
		fc."actorMetadata", fc.message, fc."createdAt", fc."updatedAt"
		FROM folder_commits fc WHERE fc.id = @id AND `+inActiveProjectEnv,
		pgx.NamedArgs{"id": id, "projectId": projectID}).Scan(&c.ID, &c.CommitID, &c.FolderID, &c.EnvID, &c.ActorType,
		&c.ActorMetadata, &c.Message, &c.CreatedAt, &c.UpdatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find folder commit").WithErrf("pit.FindCommit(id=%s): %w", id, err)
	}
	return &c, nil
}

func (s *postgres) LatestCommitID(ctx context.Context, folderID uuid.UUID, projectID string) (*uuid.UUID, error) {
	var id uuid.UUID
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, `SELECT fc.id FROM folder_commits fc
		WHERE fc."folderId" = @folderId AND `+inActiveProjectEnv+` ORDER BY fc."commitId" DESC LIMIT 1`,
		pgx.NamedArgs{"folderId": folderID, "projectId": projectID}).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find latest folder commit").WithErrf("pit.LatestCommitID(folder=%s): %w", folderID, err)
	}
	return &id, nil
}

func (s *postgres) CommitChanges(ctx context.Context, commitID uuid.UUID, projectID string) ([]models.CommitChange, error) {
	wrap := func(err error) error {
		return errutil.DatabaseErr("Failed to list commit changes").WithErrf("pit.CommitChanges(commit=%s): %w", commitID, err)
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT c.id, c."folderCommitId", c."changeType", c."isUpdate",
		fc."createdAt", c."updatedAt", fc."actorType", fc."actorMetadata", fc.message, fc."folderId",
		c."secretVersionId", c."folderVersionId", v."secretId", v.key, v.version, fv."folderId", fv.name, fv.version
		FROM folder_commit_changes c
		JOIN folder_commits fc ON fc.id = c."folderCommitId"
		LEFT JOIN secret_versions_v2 v ON v.id = c."secretVersionId"
		LEFT JOIN secret_folder_versions fv ON fv.id = c."folderVersionId"
		WHERE c."folderCommitId" = @commitId AND `+inActiveProjectEnv+` AND `+sharedVersion,
		pgx.NamedArgs{"commitId": commitID, "projectId": projectID})
	if err != nil {
		return nil, wrap(err)
	}
	changes, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (models.CommitChange, error) {
		var (
			c                            models.CommitChange
			secretID, folderID           *uuid.UUID
			key, folderName              *string
			secretVersion, folderVersion *int
		)
		err := r.Scan(&c.ID, &c.FolderCommitID, &c.ChangeType, &c.IsUpdate, &c.CommitCreatedAt, &c.UpdatedAt, &c.ActorType,
			&c.ActorMetadata, &c.Message, &c.FolderID, &c.SecretVersionID, &c.FolderVersionID,
			&secretID, &key, &secretVersion, &folderID, &folderName, &folderVersion)
		if err != nil {
			return c, err
		}
		switch {
		case secretID != nil && key != nil && *key != "" && secretVersion != nil:
			c.Secret = &models.SecretChange{SecretID: *secretID, Key: *key, Version: *secretVersion}
		case folderID != nil && folderName != nil && folderVersion != nil:
			c.Folder = &models.FolderChange{FolderID: *folderID, Name: *folderName, Version: *folderVersion}
		}
		return c, nil
	})
	if err != nil {
		return nil, wrap(err)
	}
	return changes, nil
}

func (s *postgres) FolderVersions(ctx context.Context, folderID uuid.UUID, versions []int) ([]models.FolderVersion, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT version, name, description FROM secret_folder_versions
		WHERE "folderId" = @folderId AND version = ANY(@versions)`, pgx.NamedArgs{"folderId": folderID, "versions": versions})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list folder versions").WithErrf("pit.FolderVersions(folder=%s): %w", folderID, err)
	}
	out, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (models.FolderVersion, error) {
		var v models.FolderVersion
		err := r.Scan(&v.Version, &v.Name, &v.Description)
		return v, err
	})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list folder versions").WithErrf("pit.FolderVersions(folder=%s): %w", folderID, err)
	}
	return out, nil
}

func (s *postgres) SecretVersions(ctx context.Context, secretID uuid.UUID, versions []int) ([]models.SecretVersion, error) {
	wrap := func(err error) error {
		return errutil.DatabaseErr("Failed to list secret versions").WithErrf("pit.SecretVersions(secret=%s): %w", secretID, err)
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT v.id, v."secretId", v.version, v.key, v."encryptedValue",
		v."encryptedComment", v."skipMultilineEncoding", v.metadata, v."userId", v."isRedacted", v."redactedAt",
		v."redactedByUserId", v."reminderNote", v."reminderRepeatDays", v."createdAt",
		COALESCE((SELECT array_agg(t.slug ORDER BY j.id) FROM secret_version_v2_tag_junction j
			JOIN secret_tags t ON t.id = j."secret_tagsId" WHERE j."secret_versions_v2Id" = v.id), '{}')
		FROM secret_versions_v2 v
		WHERE v."secretId" = @secretId AND v.version = ANY(@versions)
		ORDER BY v."createdAt" DESC`, pgx.NamedArgs{"secretId": secretID, "versions": versions})
	if err != nil {
		return nil, wrap(err)
	}
	out, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (models.SecretVersion, error) {
		var v models.SecretVersion
		err := r.Scan(&v.ID, &v.SecretID, &v.Version, &v.Key, &v.EncryptedValue, &v.EncryptedComment, &v.SkipMultilineEncoding,
			&v.Metadata, &v.UserID, &v.IsRedacted, &v.RedactedAt, &v.RedactedByUserID, &v.ReminderNote, &v.ReminderRepeatDays,
			&v.CreatedAt, &v.TagSlugs)
		return v, err
	})
	if err != nil {
		return nil, wrap(err)
	}
	return out, nil
}

func (s *postgres) SecretKey(ctx context.Context, secretID uuid.UUID) (*string, error) {
	var key string
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, `SELECT key FROM secrets_v2 WHERE id = @id`, pgx.NamedArgs{"id": secretID}).Scan(&key)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find secret").WithErrf("pit.SecretKey(secret=%s): %w", secretID, err)
	}
	return &key, nil
}
