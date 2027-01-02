package store

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/kmscore/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// RootKeyConfigStore persists the wrappings of the root key (kms_root_config).
// Every read goes to the primary: a lagging replica could miss the wrapping
// this instance booted on, or show a superseded ring to promote against.
type RootKeyConfigStore interface {
	FindByID(ctx context.Context, id uuid.UUID) (*models.RootKeyConfig, error)
	FindAll(ctx context.Context) ([]*models.RootKeyConfig, error)
	Insert(ctx context.Context, config *models.RootKeyConfig) error
	Save(ctx context.Context, config *models.RootKeyConfig) error
	Delete(ctx context.Context, id uuid.UUID) (bool, error)
	// DeleteAllStaged drops every wrapping that never became active.
	DeleteAllStaged(ctx context.Context) error
}

// KekHistoryStore persists the labels of instance encryption keys that were once active (kms_kek_history).
type KekHistoryStore interface {
	// FindPage returns entries newest first.
	FindPage(ctx context.Context, offset, limit int) ([]*models.KekHistoryEntry, error)
	Count(ctx context.Context) (int, error)
	FindActiveByLabel(ctx context.Context, kekLabel string) (*models.KekHistoryEntry, error)
	FindCurrent(ctx context.Context) (*models.KekHistoryEntry, error)
	Insert(ctx context.Context, entry *models.KekHistoryEntry) error
	Save(ctx context.Context, entry *models.KekHistoryEntry) error
	UpdateNameByLabel(ctx context.Context, kekLabel string, kekName *string) (int, error)
}

// LegacyKeyStore persists the single legacy encryption key snapshot (kms_legacy_encryption_keys).
type LegacyKeyStore interface {
	Find(ctx context.Context) (*models.LegacyEncryptionKey, error)
	// Insert keeps the existing row when another instance wrote it first.
	Insert(ctx context.Context, key *models.LegacyEncryptionKey) error
}

func rootErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to query KMS root key state").WithErrf("kmscore.%s: %w", op, err)
}

type postgresRootKeyConfigs struct {
	conn pgtx.Conn
}

func NewPostgresRootKeyConfigs(conn pgtx.Conn) RootKeyConfigStore {
	return &postgresRootKeyConfigs{conn: conn}
}

const rootConfigColumns = `id, "encryptedRootKey", "encryptionStrategy", "kekLabel", "kekName", "activatedAt", "supersededAt", "lastResolvedAt", "createdAt", "updatedAt"`

func scanRootConfig(row pgx.CollectableRow) (*models.RootKeyConfig, error) {
	c := &models.RootKeyConfig{}
	var strategy *string
	if err := row.Scan(&c.ID, &c.EncryptedRootKey, &strategy, &c.KekLabel, &c.KekName, &c.ActivatedAt, &c.SupersededAt, &c.LastResolvedAt, &c.CreatedAt, &c.UpdatedAt); err != nil {
		return nil, err
	}
	if strategy != nil {
		s := models.RootKeyEncryptionStrategy(*strategy)
		c.Strategy = &s
	}
	return c, nil
}

func (s *postgresRootKeyConfigs) find(ctx context.Context, where string, args pgx.NamedArgs, op string) ([]*models.RootKeyConfig, error) {
	rows, err := s.conn.Reader(pgtx.Primary).Query(ctx, `SELECT `+rootConfigColumns+` FROM kms_root_config`+where, args)
	if err != nil {
		return nil, rootErr(op, err)
	}
	configs, err := pgx.CollectRows(rows, scanRootConfig)
	if err != nil {
		return nil, rootErr(op, err)
	}
	return configs, nil
}

func (s *postgresRootKeyConfigs) FindByID(ctx context.Context, id uuid.UUID) (*models.RootKeyConfig, error) {
	configs, err := s.find(ctx, ` WHERE id = @id`, pgx.NamedArgs{"id": id}, "RootKeyConfigs.FindByID")
	if err != nil || len(configs) == 0 {
		return nil, err
	}
	return configs[0], nil
}

func (s *postgresRootKeyConfigs) FindAll(ctx context.Context) ([]*models.RootKeyConfig, error) {
	return s.find(ctx, ``, pgx.NamedArgs{}, "RootKeyConfigs.FindAll")
}

func strategyValue(strategy *models.RootKeyEncryptionStrategy) *string {
	if strategy == nil {
		return nil
	}
	value := string(*strategy)
	return &value
}

func (s *postgresRootKeyConfigs) Insert(ctx context.Context, c *models.RootKeyConfig) error {
	_, err := s.conn.Writer().Exec(ctx, `
		INSERT INTO kms_root_config (id, "encryptedRootKey", "encryptionStrategy", "kekLabel", "kekName", "activatedAt", "supersededAt")
		VALUES (@id, @encryptedRootKey, @strategy, @kekLabel, @kekName, @activatedAt, @supersededAt)`,
		pgx.NamedArgs{
			"id": c.ID, "encryptedRootKey": c.EncryptedRootKey, "strategy": strategyValue(c.Strategy),
			"kekLabel": c.KekLabel, "kekName": c.KekName, "activatedAt": c.ActivatedAt, "supersededAt": c.SupersededAt,
		})
	if err != nil {
		return rootErr("RootKeyConfigs.Insert", err)
	}
	return nil
}

func (s *postgresRootKeyConfigs) Save(ctx context.Context, c *models.RootKeyConfig) error {
	_, err := s.conn.Writer().Exec(ctx, `
		UPDATE kms_root_config SET "encryptedRootKey" = @encryptedRootKey, "encryptionStrategy" = @strategy,
			"kekLabel" = @kekLabel, "kekName" = @kekName, "activatedAt" = @activatedAt,
			"supersededAt" = @supersededAt, "lastResolvedAt" = @lastResolvedAt
		WHERE id = @id`,
		pgx.NamedArgs{
			"id": c.ID, "encryptedRootKey": c.EncryptedRootKey, "strategy": strategyValue(c.Strategy),
			"kekLabel": c.KekLabel, "kekName": c.KekName, "activatedAt": c.ActivatedAt,
			"supersededAt": c.SupersededAt, "lastResolvedAt": c.LastResolvedAt,
		})
	if err != nil {
		return rootErr("RootKeyConfigs.Save", err)
	}
	return nil
}

func (s *postgresRootKeyConfigs) Delete(ctx context.Context, id uuid.UUID) (bool, error) {
	tag, err := s.conn.Writer().Exec(ctx, `DELETE FROM kms_root_config WHERE id = @id`, pgx.NamedArgs{"id": id})
	if err != nil {
		return false, rootErr("RootKeyConfigs.Delete", err)
	}
	return tag.RowsAffected() > 0, nil
}

func (s *postgresRootKeyConfigs) DeleteAllStaged(ctx context.Context) error {
	_, err := s.conn.Writer().Exec(ctx, `DELETE FROM kms_root_config WHERE "activatedAt" IS NULL AND id <> @active`,
		pgx.NamedArgs{"active": models.RootConfigID})
	if err != nil {
		return rootErr("RootKeyConfigs.DeleteAllStaged", err)
	}
	return nil
}

type postgresKekHistory struct {
	conn pgtx.Conn
}

func NewPostgresKekHistory(conn pgtx.Conn) KekHistoryStore { return &postgresKekHistory{conn: conn} }

const kekHistoryColumns = `id, "kekLabel", "kekName", "activatedAt", "supersededAt", "retiredAt", "createdAt", "updatedAt"`

func scanKekHistory(row pgx.CollectableRow) (*models.KekHistoryEntry, error) {
	e := &models.KekHistoryEntry{}
	return e, row.Scan(&e.ID, &e.KekLabel, &e.KekName, &e.ActivatedAt, &e.SupersededAt, &e.RetiredAt, &e.CreatedAt, &e.UpdatedAt)
}

func (s *postgresKekHistory) find(ctx context.Context, rest string, args pgx.NamedArgs, op string) ([]*models.KekHistoryEntry, error) {
	rows, err := s.conn.Reader(pgtx.Primary).Query(ctx, `SELECT `+kekHistoryColumns+` FROM kms_kek_history`+rest, args)
	if err != nil {
		return nil, rootErr(op, err)
	}
	entries, err := pgx.CollectRows(rows, scanKekHistory)
	if err != nil {
		return nil, rootErr(op, err)
	}
	return entries, nil
}

func (s *postgresKekHistory) FindPage(ctx context.Context, offset, limit int) ([]*models.KekHistoryEntry, error) {
	return s.find(ctx, ` ORDER BY "activatedAt" DESC OFFSET @offset LIMIT @limit`,
		pgx.NamedArgs{"offset": offset, "limit": limit}, "KekHistory.FindPage")
}

func (s *postgresKekHistory) Count(ctx context.Context) (int, error) {
	var count int
	if err := s.conn.Reader(pgtx.Primary).QueryRow(ctx, `SELECT count(*) FROM kms_kek_history`).Scan(&count); err != nil {
		return 0, rootErr("KekHistory.Count", err)
	}
	return count, nil
}

func (s *postgresKekHistory) FindActiveByLabel(ctx context.Context, kekLabel string) (*models.KekHistoryEntry, error) {
	entries, err := s.find(ctx, ` WHERE "kekLabel" = @label AND "retiredAt" IS NULL LIMIT 1`,
		pgx.NamedArgs{"label": kekLabel}, "KekHistory.FindActiveByLabel")
	if err != nil || len(entries) == 0 {
		return nil, err
	}
	return entries[0], nil
}

func (s *postgresKekHistory) FindCurrent(ctx context.Context) (*models.KekHistoryEntry, error) {
	entries, err := s.find(ctx, ` WHERE "supersededAt" IS NULL ORDER BY "activatedAt" DESC LIMIT 1`, pgx.NamedArgs{}, "KekHistory.FindCurrent")
	if err != nil || len(entries) == 0 {
		return nil, err
	}
	return entries[0], nil
}

func (s *postgresKekHistory) Insert(ctx context.Context, e *models.KekHistoryEntry) error {
	_, err := s.conn.Writer().Exec(ctx, `
		INSERT INTO kms_kek_history (id, "kekLabel", "kekName", "activatedAt") VALUES (@id, @label, @name, @activatedAt)`,
		pgx.NamedArgs{"id": e.ID, "label": e.KekLabel, "name": e.KekName, "activatedAt": e.ActivatedAt})
	if err != nil {
		return rootErr("KekHistory.Insert", err)
	}
	return nil
}

func (s *postgresKekHistory) Save(ctx context.Context, e *models.KekHistoryEntry) error {
	_, err := s.conn.Writer().Exec(ctx, `UPDATE kms_kek_history SET "supersededAt" = @supersededAt, "retiredAt" = @retiredAt WHERE id = @id`,
		pgx.NamedArgs{"id": e.ID, "supersededAt": e.SupersededAt, "retiredAt": e.RetiredAt})
	if err != nil {
		return rootErr("KekHistory.Save", err)
	}
	return nil
}

func (s *postgresKekHistory) UpdateNameByLabel(ctx context.Context, kekLabel string, kekName *string) (int, error) {
	tag, err := s.conn.Writer().Exec(ctx, `UPDATE kms_kek_history SET "kekName" = @name WHERE "kekLabel" = @label`,
		pgx.NamedArgs{"label": kekLabel, "name": kekName})
	if err != nil {
		return 0, rootErr("KekHistory.UpdateNameByLabel", err)
	}
	return int(tag.RowsAffected()), nil
}

type postgresLegacyKeys struct {
	conn pgtx.Conn
}

func NewPostgresLegacyKeys(conn pgtx.Conn) LegacyKeyStore { return &postgresLegacyKeys{conn: conn} }

func (s *postgresLegacyKeys) Find(ctx context.Context) (*models.LegacyEncryptionKey, error) {
	key := &models.LegacyEncryptionKey{}
	err := s.conn.Reader(pgtx.Primary).QueryRow(ctx,
		`SELECT id, "encryptedKeySnapshot" FROM kms_legacy_encryption_keys WHERE id = @id`,
		pgx.NamedArgs{"id": models.LegacyEncryptionKeyID}).Scan(&key.ID, &key.EncryptedKeySnapshot)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row is not an error, see LegacyKeyStore
	}
	if err != nil {
		return nil, rootErr("LegacyKeys.Find", err)
	}
	return key, nil
}

func (s *postgresLegacyKeys) Insert(ctx context.Context, key *models.LegacyEncryptionKey) error {
	_, err := s.conn.Writer().Exec(ctx, `
		INSERT INTO kms_legacy_encryption_keys (id, "encryptedKeySnapshot") VALUES (@id, @snapshot) ON CONFLICT (id) DO NOTHING`,
		pgx.NamedArgs{"id": key.ID, "snapshot": key.EncryptedKeySnapshot})
	if err != nil {
		return rootErr("LegacyKeys.Insert", err)
	}
	return nil
}
