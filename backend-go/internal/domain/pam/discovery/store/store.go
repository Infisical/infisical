// Package store persists PAM discovery sources, runs and discovered accounts.
package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/discovery/models"
)

// Store is the discovery persistence boundary. Lookups return (nil, nil) when the row is absent.
type Store interface {
	FindSource(ctx context.Context, id uuid.UUID) (*models.Source, error)
	// ListSources returns the project's sources ordered by name; search matches the name case-insensitively.
	ListSources(ctx context.Context, projectID, search string) ([]*models.Source, error)
	DeleteSource(ctx context.Context, id uuid.UUID) (*models.Source, error)

	// LatestRuns returns the most recent run of each source that has one.
	LatestRuns(ctx context.Context, sourceIDs []uuid.UUID) (map[uuid.UUID]models.Run, error)
	// ListRuns returns a source's runs, newest first.
	ListRuns(ctx context.Context, sourceID uuid.UUID, offset, limit int) ([]models.Run, error)
	HasRunningRun(ctx context.Context, sourceID uuid.UUID) (bool, error)

	// ListStaged returns accounts neither imported nor stale, ordered by name, and their total count.
	ListStaged(ctx context.Context, sourceID uuid.UUID, page models.Page) ([]models.StagedAccount, int, error)
	// ListStale returns imported accounts flagged stale, ordered by the managed account's name, and their total count.
	ListStale(ctx context.Context, sourceID uuid.UUID, page models.Page) ([]models.StaleAccount, int, error)
	DependenciesOf(ctx context.Context, discoveredAccountIDs []uuid.UUID) ([]models.Dependency, error)
}
