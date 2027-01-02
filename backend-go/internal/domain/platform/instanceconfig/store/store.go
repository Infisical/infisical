// Package store defines persistence for the instance configuration: the super_admin row in Postgres
// and the copy every pod shares through the key store.
package store

import (
	"context"

	"github.com/infisical/api/internal/domain/platform/instanceconfig/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Store is the persistence contract for the single super_admin row. Every implementation (Postgres,
// the in-memory fake) must pass instanceconfigtest.RunStoreContract.
type Store interface {
	// Find returns nil when the row does not exist (yet, on the replica asked).
	Find(ctx context.Context, from pgtx.ReadFrom) (*models.InstanceConfig, error)
	// FindForUpdate locks the row until the surrounding transaction ends.
	FindForUpdate(ctx context.Context) (*models.InstanceConfig, error)
	// CreateIfMissing inserts the row unless one exists, so pods booting together leave one row.
	CreateIfMissing(ctx context.Context, config *models.InstanceConfig) error
	Save(ctx context.Context, config *models.InstanceConfig) error
}

// Cache is the copy of the configuration shared by every pod.
type Cache interface {
	Get(ctx context.Context) (*models.InstanceConfig, error)
	Set(ctx context.Context, config *models.InstanceConfig) error
	// SetIfAbsent writes only when no copy exists, so a lagging replica's row never replaces a newer one.
	SetIfAbsent(ctx context.Context, config *models.InstanceConfig) error
	Clear(ctx context.Context) error
}
