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

const versionColumns = `v.id, v."secretId", v.version, v.key, v."encryptedValue", v."encryptedComment",
	v."skipMultilineEncoding", v.metadata, v."userId", v."isRedacted", v."redactedAt", v."redactedByUserId",
	v."reminderNote", v."reminderRepeatDays", v."createdAt", v."folderId", v.type, v."updatedAt", v."userActorId",
	v."identityActorId", v."actorType", v."parentVersionId", v."secretValueBlindIndex", v."secretValueOrgBlindIndex"`

func versionFields(v *models.VersionRecord) []any {
	return []any{&v.ID, &v.SecretID, &v.Version, &v.Key, &v.EncryptedValue, &v.EncryptedComment,
		&v.SkipMultilineEncoding, &v.Metadata, &v.UserID, &v.IsRedacted, &v.RedactedAt, &v.RedactedByUserID,
		&v.ReminderNote, &v.ReminderRepeatDays, &v.CreatedAt, &v.FolderID, &v.Type, &v.UpdatedAt, &v.UserActorID,
		&v.IdentityActorID, &v.ActorType, &v.ParentVersionID, &v.SecretValueBlindIndex, &v.SecretValueOrgBlindIndex}
}

func (s *postgres) FindSecret(ctx context.Context, id uuid.UUID) (*models.Secret, error) {
	var sec models.Secret
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, `SELECT s.id, s."folderId", e."projectId", s.type, s."userId", s.key,
		COALESCE((SELECT array_agg(t.slug ORDER BY t.slug) FROM secret_v2_tag_junction j
			JOIN secret_tags t ON t.id = j."secret_tagsId" WHERE j."secrets_v2Id" = s.id), '{}')
		FROM secrets_v2 s
		LEFT JOIN secret_folders f ON f.id = s."folderId"
		LEFT JOIN project_environments e ON e.id = f."envId"
		WHERE s.id = @id`, pgx.NamedArgs{"id": id}).
		Scan(&sec.ID, &sec.FolderID, &sec.ProjectID, &sec.Type, &sec.UserID, &sec.Key, &sec.TagSlugs)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find secret").WithErrf("pit.FindSecret(id=%s): %w", id, err)
	}
	return &sec, nil
}

func (s *postgres) ListSecretVersions(ctx context.Context, secretID uuid.UUID, limit, offset int) ([]models.ListedVersion, error) {
	wrap := func(err error) error {
		return errutil.DatabaseErr("Failed to list secret versions").WithErrf("pit.ListSecretVersions(secret=%s): %w", secretID, err)
	}
	var limitArg *int
	if limit != 0 {
		limitArg = &limit
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT `+versionColumns+`,
		ua.username, i.name, am.id, am."actorGroupId", t.slug
		FROM secret_versions_v2 v
		LEFT JOIN secret_folders f ON f.id = v."folderId"
		LEFT JOIN project_environments e ON e.id = f."envId" AND e."deleteAfter" IS NULL
		LEFT JOIN users ua ON ua.id = v."userActorId"
		LEFT JOIN identities i ON i.id = v."identityActorId"
		LEFT JOIN user_group_membership ugm ON ugm."userId" = ua.id
		LEFT JOIN identity_group_membership igm ON igm."identityId" = i.id
		LEFT JOIN memberships am ON am.scope = 'project' AND am."scopeProjectId" = e."projectId"
			AND (am."actorUserId" = v."userActorId" OR am."actorIdentityId" = v."identityActorId"
				OR am."actorGroupId" = ugm."groupId" OR am."actorGroupId" = igm."groupId")
		LEFT JOIN secret_version_v2_tag_junction j ON j."secret_versions_v2Id" = v.id
		LEFT JOIN secret_tags t ON t.id = j."secret_tagsId"
		WHERE v."secretId" = @secretId
		ORDER BY v."createdAt" DESC
		LIMIT @limit OFFSET @offset`, pgx.NamedArgs{"secretId": secretID, "limit": limitArg, "offset": offset})
	if err != nil {
		return nil, wrap(err)
	}
	defer rows.Close()
	var out []models.ListedVersion
	index := map[uuid.UUID]int{}
	for rows.Next() {
		var v models.ListedVersion
		var tag *string
		dest := append(versionFields(&v.VersionRecord), &v.UserActorName, &v.IdentityActorName, &v.MembershipID, &v.GroupID, &tag)
		if err := rows.Scan(dest...); err != nil {
			return nil, wrap(err)
		}
		i, seen := index[v.ID]
		if !seen {
			i = len(out)
			index[v.ID] = i
			v.TagSlugs = nil
			out = append(out, v)
		}
		if tag != nil && !containsString(out[i].TagSlugs, *tag) {
			out[i].TagSlugs = append(out[i].TagSlugs, *tag)
		}
	}
	if err := rows.Err(); err != nil {
		return nil, wrap(err)
	}
	return out, nil
}

func containsString(list []string, v string) bool {
	for _, s := range list {
		if s == v {
			return true
		}
	}
	return false
}

func (s *postgres) FindVersion(ctx context.Context, id uuid.UUID) (*models.VersionRecord, error) {
	var v models.VersionRecord
	dest := append(versionFields(&v), &v.ProjectID, &v.TagSlugs)
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, `SELECT `+versionColumns+`, e."projectId",
		COALESCE((SELECT array_agg(t.slug ORDER BY j.id) FROM secret_version_v2_tag_junction j
			JOIN secret_tags t ON t.id = j."secret_tagsId" WHERE j."secret_versions_v2Id" = v.id), '{}')
		FROM secret_versions_v2 v
		LEFT JOIN secrets_v2 s ON s.id = v."secretId"
		LEFT JOIN secret_folders f ON f.id = s."folderId"
		LEFT JOIN project_environments e ON e.id = f."envId" AND e."deleteAfter" IS NULL
		WHERE v.id = @id`, pgx.NamedArgs{"id": id}).Scan(dest...)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find secret version").WithErrf("pit.FindVersion(id=%s): %w", id, err)
	}
	return &v, nil
}

func (s *postgres) LatestVersion(ctx context.Context, folderID, secretID uuid.UUID) (*int, error) {
	var version int
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, `SELECT v.version FROM secret_versions_v2 v
		WHERE v."folderId" = @folderId AND v."secretId" = @secretId
			AND v.version = (SELECT max(version) FROM secret_versions_v2 WHERE "secretId" = @secretId)
		LIMIT 1`, pgx.NamedArgs{"folderId": folderID, "secretId": secretID}).Scan(&version)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find latest secret version").
			WithErrf("pit.LatestVersion(folder=%s, secret=%s): %w", folderID, secretID, err)
	}
	return &version, nil
}

func (s *postgres) RedactVersion(ctx context.Context, id uuid.UUID, r models.Redaction) (*models.VersionRecord, error) {
	var v models.VersionRecord
	err := s.conn.Writer().QueryRow(ctx, `UPDATE secret_versions_v2 v SET "encryptedValue" = @value,
		"secretValueBlindIndex" = NULL, "secretValueOrgBlindIndex" = NULL, "isRedacted" = true,
		"redactedAt" = @at, "redactedByUserId" = @userId
		WHERE v.id = @id RETURNING `+versionColumns,
		pgx.NamedArgs{"id": id, "value": r.EncryptedValue, "at": r.At, "userId": r.ByUserID}).Scan(versionFields(&v)...)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to redact secret version").WithErrf("pit.RedactVersion(id=%s): %w", id, err)
	}
	return &v, nil
}

func (s *postgres) ChildVersions(ctx context.Context, parentIDs []uuid.UUID) ([]models.ChildVersion, error) {
	// Primary: the cascade must see the redactions it just wrote.
	rows, err := s.conn.Reader(pgtx.Primary).Query(ctx, `SELECT id, "isRedacted" FROM secret_versions_v2
		WHERE "parentVersionId" = ANY(@ids)`, pgx.NamedArgs{"ids": parentIDs})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find child secret versions").WithErrf("pit.ChildVersions: %w", err)
	}
	out, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (models.ChildVersion, error) {
		var c models.ChildVersion
		return c, r.Scan(&c.ID, &c.IsRedacted)
	})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find child secret versions").WithErrf("pit.ChildVersions: %w", err)
	}
	return out, nil
}

func (s *postgres) RedactVersions(ctx context.Context, ids []uuid.UUID, r models.Redaction) error {
	_, err := s.conn.Writer().Exec(ctx, `UPDATE secret_versions_v2 SET "encryptedValue" = @value, "isRedacted" = true,
		"redactedAt" = @at, "redactedByUserId" = @userId WHERE id = ANY(@ids)`,
		pgx.NamedArgs{"ids": ids, "value": r.EncryptedValue, "at": r.At, "userId": r.ByUserID})
	if err != nil {
		return errutil.DatabaseErr("Failed to redact secret versions").WithErrf("pit.RedactVersions: %w", err)
	}
	return nil
}
