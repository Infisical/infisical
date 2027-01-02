package store

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/secretsmanager/secrets/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct {
	conn pgtx.Conn
}

// NewPostgres returns the Store backed by secrets_v2, secret_versions_v2 and their tag junctions.
// Writes touch several tables; run them through a pgtx.Runner so they commit together.
func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

const secretColumns = `s.id, s.version, s.type, s.key, s."encryptedValue", s."encryptedComment", s."reminderNote",
	s."reminderRepeatDays", s."skipMultilineEncoding", s."userId", s."folderId", s."secretValueBlindIndex",
	s."secretValueOrgBlindIndex", s."createdAt", s."updatedAt",
	COALESCE((SELECT array_agg(j."secret_tagsId") FROM secret_v2_tag_junction j WHERE j."secrets_v2Id" = s.id), '{}') AS "tagIds"`

type row struct {
	ID                       uuid.UUID   `db:"id"`
	Version                  int         `db:"version"`
	Type                     string      `db:"type"`
	Key                      string      `db:"key"`
	EncryptedValue           []byte      `db:"encryptedValue"`
	EncryptedComment         []byte      `db:"encryptedComment"`
	ReminderNote             *string     `db:"reminderNote"`
	ReminderRepeatDays       *int        `db:"reminderRepeatDays"`
	SkipMultilineEncoding    *bool       `db:"skipMultilineEncoding"`
	UserID                   *uuid.UUID  `db:"userId"`
	FolderID                 uuid.UUID   `db:"folderId"`
	SecretValueBlindIndex    *string     `db:"secretValueBlindIndex"`
	SecretValueOrgBlindIndex *string     `db:"secretValueOrgBlindIndex"`
	CreatedAt                time.Time   `db:"createdAt"`
	UpdatedAt                time.Time   `db:"updatedAt"`
	TagIDs                   []uuid.UUID `db:"tagIds"`
}

func (r *row) record() models.Record {
	return models.Record{
		ID: r.ID, Version: r.Version, Type: models.Type(r.Type), Key: r.Key, EncryptedValue: r.EncryptedValue,
		EncryptedComment: r.EncryptedComment, ReminderNote: r.ReminderNote, ReminderRepeatDays: r.ReminderRepeatDays,
		SkipMultilineEncoding: r.SkipMultilineEncoding, UserID: r.UserID, FolderID: r.FolderID,
		ValueBlindIndex: r.SecretValueBlindIndex, OrgValueBlindIndex: r.SecretValueOrgBlindIndex,
		TagIDs: r.TagIDs, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt,
	}
}

func dbErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to access secrets").WithErrf("secrets store %s: %w", op, err)
}

func (s *postgres) one(ctx context.Context, q pg.Querier, op, where string, args pgx.NamedArgs) (*models.Secret, error) {
	rows, err := q.Query(ctx, `SELECT `+secretColumns+` FROM secrets_v2 s WHERE `+where, args)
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
	return models.Restore(r.record()), nil
}

func (s *postgres) Create(ctx context.Context, secret *models.Secret, actor models.Actor) (*models.Secret, error) {
	rec := secret.Record()
	w := s.conn.Writer()
	_, err := w.Exec(ctx, `
		INSERT INTO secrets_v2 (id, version, type, key, "encryptedValue", "encryptedComment", "reminderNote",
			"reminderRepeatDays", "skipMultilineEncoding", "userId", "folderId", "secretValueBlindIndex", "secretValueOrgBlindIndex")
		VALUES (@id, @version, @type, @key, @value, @comment, @note, @days, @skip, @userId, @folderId, @blind, @orgBlind)`,
		recordArgs(rec))
	if err != nil {
		return nil, dbErr("Create", err)
	}
	if err := s.linkTags(ctx, w, rec.ID, rec.TagIDs); err != nil {
		return nil, err
	}
	created, err := s.one(ctx, w, "Create", `s.id = @id`, pgx.NamedArgs{"id": rec.ID})
	if err != nil {
		return nil, err
	}
	return created, s.insertVersion(ctx, w, created.Record(), actor)
}

func recordArgs(rec models.Record) pgx.NamedArgs {
	return pgx.NamedArgs{
		"id": rec.ID, "version": rec.Version, "type": string(rec.Type), "key": rec.Key, "value": rec.EncryptedValue,
		"comment": rec.EncryptedComment, "note": rec.ReminderNote, "days": rec.ReminderRepeatDays,
		"skip": rec.SkipMultilineEncoding, "userId": rec.UserID, "folderId": rec.FolderID,
		"blind": rec.ValueBlindIndex, "orgBlind": rec.OrgValueBlindIndex,
	}
}

func (s *postgres) linkTags(ctx context.Context, w pg.Querier, secretID uuid.UUID, tagIDs []uuid.UUID) error {
	if len(tagIDs) == 0 {
		return nil
	}
	_, err := w.Exec(ctx, `INSERT INTO secret_v2_tag_junction ("secrets_v2Id", "secret_tagsId") SELECT @id, unnest(@tags::uuid[])`,
		pgx.NamedArgs{"id": secretID, "tags": tagIDs})
	if err != nil {
		return dbErr("linkTags", err)
	}
	return nil
}

func (s *postgres) insertVersion(ctx context.Context, w pg.Querier, rec models.Record, actor models.Actor) error {
	args := recordArgs(rec)
	args["actorType"] = actor.Type
	args["userActorId"] = actor.UserID
	args["identityActorId"] = actor.IdentityID
	var versionID uuid.UUID
	err := w.QueryRow(ctx, `
		INSERT INTO secret_versions_v2 (version, type, key, "encryptedValue", "encryptedComment", "reminderNote",
			"reminderRepeatDays", "skipMultilineEncoding", "secretId", "folderId", "userId", "actorType", "userActorId",
			"identityActorId", "secretValueBlindIndex", "secretValueOrgBlindIndex")
		VALUES (@version, @type, @key, @value, @comment, @note, @days, @skip, @id, @folderId, @userId, @actorType,
			@userActorId, @identityActorId, @blind, @orgBlind)
		RETURNING id`, args).Scan(&versionID)
	if err != nil {
		return dbErr("insertVersion", err)
	}
	if len(rec.TagIDs) == 0 {
		return nil
	}
	_, err = w.Exec(ctx, `
		INSERT INTO secret_version_v2_tag_junction ("secret_versions_v2Id", "secret_tagsId") SELECT @id, unnest(@tags::uuid[])`,
		pgx.NamedArgs{"id": versionID, "tags": rec.TagIDs})
	if err != nil {
		return dbErr("insertVersion tags", err)
	}
	return nil
}

func keyFilter(key Key) (string, pgx.NamedArgs) {
	args := pgx.NamedArgs{"folderId": key.FolderID, "key": key.Key, "type": string(key.Type), "userId": key.UserID}
	if key.Type == models.TypePersonal {
		return `s."folderId" = @folderId AND s.key = @key AND s.type = @type AND s."userId" = @userId`, args
	}
	return `s."folderId" = @folderId AND s.key = @key AND s.type = @type`, args
}

func (s *postgres) Find(ctx context.Context, key Key) (*models.Secret, error) {
	where, args := keyFilter(key)
	return s.one(ctx, s.conn.Reader(pgtx.Primary), "Find", where, args)
}

func (s *postgres) FindByID(ctx context.Context, id uuid.UUID) (*models.Secret, error) {
	return s.one(ctx, s.conn.Reader(pgtx.Primary), "FindByID", `s.id = @id`, pgx.NamedArgs{"id": id})
}

func (s *postgres) Save(ctx context.Context, secret *models.Secret, actor models.Actor) (*models.Secret, error) {
	rec := secret.Record()
	w := s.conn.Writer()
	tag, err := w.Exec(ctx, `
		UPDATE secrets_v2 SET version = @version, key = @key, "encryptedValue" = @value, "encryptedComment" = @comment,
			"reminderNote" = @note, "reminderRepeatDays" = @days, "skipMultilineEncoding" = @skip,
			"secretValueBlindIndex" = @blind, "secretValueOrgBlindIndex" = @orgBlind, "updatedAt" = now()
		WHERE id = @id`, recordArgs(rec))
	if err != nil {
		return nil, dbErr("Save", err)
	}
	if tag.RowsAffected() == 0 {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	if _, err := w.Exec(ctx, `DELETE FROM secret_v2_tag_junction WHERE "secrets_v2Id" = @id`, pgx.NamedArgs{"id": rec.ID}); err != nil {
		return nil, dbErr("Save tags", err)
	}
	if err := s.linkTags(ctx, w, rec.ID, rec.TagIDs); err != nil {
		return nil, err
	}
	saved, err := s.one(ctx, w, "Save", `s.id = @id`, pgx.NamedArgs{"id": rec.ID})
	if err != nil {
		return nil, err
	}
	return saved, s.insertVersion(ctx, w, saved.Record(), actor)
}

func (s *postgres) Delete(ctx context.Context, key Key) ([]*models.Secret, error) {
	where, args := keyFilter(key)
	if key.Type == models.TypeShared {
		where = `s."folderId" = @folderId AND s.key = @key`
	}
	rows, err := s.conn.Writer().Query(ctx, `
		WITH doomed AS (SELECT `+secretColumns+` FROM secrets_v2 s WHERE `+where+`),
		gone AS (DELETE FROM secrets_v2 WHERE id IN (SELECT id FROM doomed))
		SELECT * FROM doomed`, args)
	if err != nil {
		return nil, dbErr("Delete", err)
	}
	deleted, err := pgx.CollectRows(rows, pgx.RowToStructByName[row])
	if err != nil {
		return nil, dbErr("Delete", err)
	}
	out := make([]*models.Secret, 0, len(deleted))
	for i := range deleted {
		out = append(out, models.Restore(deleted[i].record()))
	}
	return out, nil
}

type versionRow struct {
	ID                       uuid.UUID   `db:"id"`
	SecretID                 uuid.UUID   `db:"secretId"`
	Version                  int         `db:"version"`
	Type                     string      `db:"type"`
	Key                      string      `db:"key"`
	EncryptedValue           []byte      `db:"encryptedValue"`
	EncryptedComment         []byte      `db:"encryptedComment"`
	ReminderNote             *string     `db:"reminderNote"`
	ReminderRepeatDays       *int        `db:"reminderRepeatDays"`
	SkipMultilineEncoding    *bool       `db:"skipMultilineEncoding"`
	UserID                   *uuid.UUID  `db:"userId"`
	FolderID                 uuid.UUID   `db:"folderId"`
	SecretValueBlindIndex    *string     `db:"secretValueBlindIndex"`
	SecretValueOrgBlindIndex *string     `db:"secretValueOrgBlindIndex"`
	CreatedAt                time.Time   `db:"createdAt"`
	UpdatedAt                time.Time   `db:"updatedAt"`
	ActorType                *string     `db:"actorType"`
	UserActorID              *uuid.UUID  `db:"userActorId"`
	IdentityActorID          *uuid.UUID  `db:"identityActorId"`
	TagIDs                   []uuid.UUID `db:"tagIds"`
}

func (s *postgres) Versions(ctx context.Context, secretID uuid.UUID) ([]models.Version, error) {
	rows, err := s.conn.Reader(pgtx.Primary).Query(ctx, `
		SELECT v.id, v."secretId", v.version, v.type, v.key, v."encryptedValue", v."encryptedComment", v."reminderNote",
			v."reminderRepeatDays", v."skipMultilineEncoding", v."userId", v."folderId", v."secretValueBlindIndex",
			v."secretValueOrgBlindIndex", v."createdAt", v."updatedAt", v."actorType", v."userActorId", v."identityActorId",
			COALESCE((SELECT array_agg(j."secret_tagsId") FROM secret_version_v2_tag_junction j
				WHERE j."secret_versions_v2Id" = v.id), '{}') AS "tagIds"
		FROM secret_versions_v2 v WHERE v."secretId" = @id ORDER BY v.version DESC`, pgx.NamedArgs{"id": secretID})
	if err != nil {
		return nil, dbErr("Versions", err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[versionRow])
	if err != nil {
		return nil, dbErr("Versions", err)
	}
	out := make([]models.Version, 0, len(found))
	for _, v := range found {
		actor := models.Actor{UserID: v.UserActorID, IdentityID: v.IdentityActorID}
		if v.ActorType != nil {
			actor.Type = *v.ActorType
		}
		out = append(out, models.Version{ID: v.ID, SecretID: v.SecretID, Actor: actor, Secret: models.Record{
			ID: v.SecretID, Version: v.Version, Type: models.Type(v.Type), Key: v.Key, EncryptedValue: v.EncryptedValue,
			EncryptedComment: v.EncryptedComment, ReminderNote: v.ReminderNote, ReminderRepeatDays: v.ReminderRepeatDays,
			SkipMultilineEncoding: v.SkipMultilineEncoding, UserID: v.UserID, FolderID: v.FolderID,
			ValueBlindIndex: v.SecretValueBlindIndex, OrgValueBlindIndex: v.SecretValueOrgBlindIndex, TagIDs: v.TagIDs,
			CreatedAt: v.CreatedAt, UpdatedAt: v.UpdatedAt,
		}})
	}
	return out, nil
}
