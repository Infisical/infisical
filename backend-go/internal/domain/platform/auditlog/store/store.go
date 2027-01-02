// Package store reads and writes stored audit logs.
package store

import (
	"context"
	"time"

	"github.com/infisical/api/internal/domain/platform/auditlog/models"
)

// Store is the audit log storage. Postgres implements all of it.
type Store interface {
	Backend() models.Backend
	// InsertBatch is idempotent on the log id. A big batch is several statements: run it in a
	// transaction so it lands whole or not at all.
	InsertBatch(ctx context.Context, logs []*models.Log) error
	// Find returns the matching logs, newest first.
	Find(ctx context.Context, filter *models.Filter, page models.Page) ([]*models.Log, error)
	// CountMatches counts matching logs up to limit.
	CountMatches(ctx context.Context, filter *models.Filter, limit int) (int, error)
	// DeleteExpired deletes up to limit logs that expired before the given time and returns how
	// many. Run it in a transaction: it bounds its own statement time.
	DeleteExpired(ctx context.Context, before time.Time, limit int) (int, error)
}
