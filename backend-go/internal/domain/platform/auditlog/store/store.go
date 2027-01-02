// Package store reads and writes stored audit logs.
package store

import (
	"context"
	"time"

	"github.com/infisical/api/internal/domain/platform/auditlog/models"
)

// Writer stores batches of logs.
type Writer interface {
	// InsertBatch is idempotent on the log id. In Postgres a big batch is several statements: run it
	// in a transaction so it lands whole or not at all.
	InsertBatch(ctx context.Context, logs []*models.Log) error
}

// Reader reads stored logs. Postgres and ClickHouse both implement it.
type Reader interface {
	Backend() models.Backend
	// Find returns the matching logs, newest first.
	Find(ctx context.Context, filter *models.Filter, page models.Page) ([]*models.Log, error)
	// FindOlder returns up to limit matching logs older than the cursor, newest first; a nil cursor
	// starts at the newest. Unlike Find it is bounded only by the context's deadline.
	FindOlder(ctx context.Context, filter *models.Filter, after *models.Cursor, limit int) ([]*models.Log, error)
	// CountMatches counts matching logs up to limit.
	CountMatches(ctx context.Context, filter *models.Filter, limit int) (int, error)
}

// Store is everything Postgres does with audit logs. ClickHouse expires logs with the table's TTL,
// so it has no DeleteExpired.
type Store interface {
	Reader
	Writer
	// DeleteExpired deletes up to limit logs that expired before the given time and returns how
	// many. Run it in a transaction: it bounds its own statement time.
	DeleteExpired(ctx context.Context, before time.Time, limit int) (int, error)
	// ApproximateRowCount estimates how many logs Postgres holds from the planner's statistics.
	ApproximateRowCount(ctx context.Context) (int64, error)
}
