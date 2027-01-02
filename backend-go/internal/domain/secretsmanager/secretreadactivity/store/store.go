// Package store persists secret read activity in the month-partitioned secret_read_activity table.
package store

import (
	"context"
	"time"

	"github.com/infisical/api/internal/domain/secretsmanager/secretreadactivity/models"
)

// Store is the persistence contract. Every implementation (Postgres, the in-memory fake) must
// pass secretreadactivitytest.RunStoreContract.
type Store interface {
	// UpsertLastReads keeps, per object, reader, type and month, the latest read.
	UpsertLastReads(ctx context.Context, reads []models.LastRead) error
	// FindLastReads folds each reader's months into their latest read at or after since.
	FindLastReads(ctx context.Context, objectIDs []string, since time.Time) ([]models.LastRead, error)
	// CreateMonthlyPartitions makes sure count months starting at firstMonth have a partition and
	// returns how many it created.
	CreateMonthlyPartitions(ctx context.Context, firstMonth time.Time, count int) (int, error)
	// DropPartitionsEndingBefore drops every partition whose range ends at or before cutoff and
	// returns how many it dropped.
	DropPartitionsEndingBefore(ctx context.Context, cutoff time.Time) (int, error)
}
