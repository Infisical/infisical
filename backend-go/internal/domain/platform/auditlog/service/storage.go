package service

import (
	"context"
	"log/slog"

	"github.com/infisical/api/internal/platform/auth"
)

// RowCounter estimates how many audit logs Postgres holds.
type RowCounter interface {
	ApproximateRowCount(ctx context.Context) (int64, error)
}

type StorageDeps struct {
	Logs   RowCounter
	Access ReadAccess
	// StoresInClickHouse is whether this instance writes audit logs to ClickHouse.
	StoresInClickHouse bool
	GenerationDisabled bool
	// StorageDisabled is DISABLE_POSTGRES_AUDIT_LOG_STORAGE, which an instance admin can change at runtime.
	StorageDisabled func(ctx context.Context) bool
}

// PostgresStorageStatus is what an organization is shown about audit logs kept in Postgres.
type PostgresStorageStatus struct {
	ClickHouseConfigured bool
	GenerationDisabled   bool
	StorageDisabled      bool
	RowCount             int64
}

// Storage reports on where audit logs are stored.
type Storage struct {
	logger *slog.Logger
	deps   *StorageDeps
}

func NewStorage(logger *slog.Logger, deps *StorageDeps) *Storage {
	return &Storage{logger: logger.With(slog.String("service", "auditlog-storage")), deps: deps}
}

// PostgresStatus reports a row count of zero when the count cannot be read.
func (s *Storage) PostgresStatus(ctx context.Context, actor *auth.Identity) (*PostgresStorageStatus, error) {
	if err := s.deps.Access.AssertOrgRead(ctx, actor); err != nil {
		return nil, err
	}
	rowCount, err := s.deps.Logs.ApproximateRowCount(ctx)
	if err != nil {
		s.logger.ErrorContext(ctx, "Failed to get approximate audit log row count", slog.Any("error", err))
		rowCount = 0
	}
	return &PostgresStorageStatus{
		ClickHouseConfigured: s.deps.StoresInClickHouse,
		GenerationDisabled:   s.deps.GenerationDisabled,
		StorageDisabled:      s.deps.StorageDisabled(ctx),
		RowCount:             rowCount,
	}, nil
}
