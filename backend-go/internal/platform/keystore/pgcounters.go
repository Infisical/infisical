package keystore

import (
	"context"
	"errors"
	"log/slog"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg"
)

const (
	pruneStatementTimeout = 10 * time.Minute
	pruneBatchSize        = 10000
	pruneMaxRetries       = 3
	pruneBreather         = 10 * time.Millisecond
)

// PgKeyValueStore is the key_value_store table: counters that must survive a Redis flush.
type PgKeyValueStore struct {
	db     pg.DB
	logger *slog.Logger
}

func NewPgKeyValueStore(db pg.DB, logger *slog.Logger) *PgKeyValueStore {
	return &PgKeyValueStore{db: db, logger: logger}
}

// IncrementBy creates the counter at 1 or adds incr to an existing one, whatever incr is; that first
// value is what the TypeScript DAL writes. A nil expiresAt leaves an existing expiry alone.
func (s *PgKeyValueStore) IncrementBy(ctx context.Context, key string, incr int64, expiresAt *time.Time, tx pg.Querier) (int64, error) {
	var q pg.Querier = s.db.Primary()
	if tx != nil {
		q = tx
	}
	var value *int64
	err := q.QueryRow(ctx, `
		INSERT INTO key_value_store (key, "integerValue", "expiresAt")
		VALUES (@key, 1, @expiresAt)
		ON CONFLICT (key) DO UPDATE SET
			"integerValue" = key_value_store."integerValue" + @incr,
			"expiresAt" = COALESCE(@expiresAt, key_value_store."expiresAt")
		RETURNING "integerValue"`,
		pgx.NamedArgs{"key": key, "incr": incr, "expiresAt": expiresAt},
	).Scan(&value)
	if err != nil {
		return 0, errutil.DatabaseErr("Failed to increment key value").WithErrf("keystore.IncrementBy(key=%s): %w", key, err)
	}
	if value == nil {
		return 0, nil
	}
	return *value, nil
}

// FindOneInt returns 0 for a missing or expired key. Outside a transaction it reads a replica.
func (s *PgKeyValueStore) FindOneInt(ctx context.Context, key string, tx pg.Querier) (int64, error) {
	var q pg.Querier = s.db.Replica()
	if tx != nil {
		q = tx
	}
	var value *int64
	err := q.QueryRow(ctx, `
		SELECT "integerValue" FROM key_value_store
		WHERE key = @key AND ("expiresAt" IS NULL OR "expiresAt" > NOW())
		LIMIT 1`,
		pgx.NamedArgs{"key": key},
	).Scan(&value)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, nil
	}
	if err != nil {
		return 0, errutil.DatabaseErr("Failed to find key value").WithErrf("keystore.FindOneInt(key=%s): %w", key, err)
	}
	if value == nil {
		return 0, nil
	}
	return *value, nil
}

// PruneExpiredKeys deletes expired rows in batches until none are left. It gives up after three
// consecutive failed batches and leaves the rest for the next daily run.
func (s *PgKeyValueStore) PruneExpiredKeys(ctx context.Context) {
	s.logger.InfoContext(ctx, "daily-resource-cleanup: db key value store clean up started")
	failures := 0
	for {
		deleted, err := s.pruneBatch(ctx)
		if err != nil {
			failures++
			s.logger.ErrorContext(ctx, "Failed to clean up db key value", "error", err)
		} else {
			failures = 0
		}
		if sleep(ctx, pruneBreather) != nil {
			break
		}
		if deleted == 0 && (failures == 0 || failures >= pruneMaxRetries) {
			break
		}
	}
	s.logger.InfoContext(ctx, "daily-resource-cleanup: db key value store clean up completed")
}

func (s *PgKeyValueStore) pruneBatch(ctx context.Context) (int64, error) {
	tx, err := s.db.Primary().Begin(ctx)
	if err != nil {
		return 0, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	if _, err := tx.Exec(ctx, `SELECT set_config('statement_timeout', $1, true)`, strconv.FormatInt(pruneStatementTimeout.Milliseconds(), 10)); err != nil {
		return 0, err
	}
	tag, err := tx.Exec(ctx, `
		DELETE FROM key_value_store WHERE key IN (
			SELECT key FROM key_value_store WHERE "expiresAt" < NOW() LIMIT $1
		)`, pruneBatchSize)
	if err != nil {
		return 0, err
	}
	if err := tx.Commit(ctx); err != nil {
		return 0, err
	}
	return tag.RowsAffected(), nil
}
