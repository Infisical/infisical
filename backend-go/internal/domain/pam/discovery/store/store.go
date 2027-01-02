// Package store persists PAM discovery sources, runs and discovered accounts.
package store

import (
	"errors"
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/discovery/models"
)

// Store is the discovery persistence boundary. Lookups return (nil, nil) when the row is absent.
var (
	// ErrDuplicateName means the project already has a source with the name.
	ErrDuplicateName = errors.New("discovery source name already exists")
	// ErrMissingReference means the gateway, gateway pool or credential account does not exist.
	ErrMissingReference = errors.New("discovery source references a missing row")
)

type Store interface {
	FindSource(ctx context.Context, id uuid.UUID) (*models.Source, error)
	// ListSources returns the project's sources ordered by name; search matches the name case-insensitively.
	ListSources(ctx context.Context, projectID, search string) ([]*models.Source, error)
	DeleteSource(ctx context.Context, id uuid.UUID) (*models.Source, error)
	// CreateSource stores a new source; ErrDuplicateName and ErrMissingReference report constraint violations.
	CreateSource(ctx context.Context, src *models.Source) (*models.Source, error)
	// UpdateSource stores a source's editable fields and returns nil when it no longer exists.
	UpdateSource(ctx context.Context, src *models.Source) (*models.Source, error)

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
