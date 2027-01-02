// Package store persists PAM discovery sources, runs and discovered accounts.
package store

import (
	"context"
	"errors"
	"time"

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
	// AccountDependencies returns a managed account's dependencies ordered by machine, then name.
	AccountDependencies(ctx context.Context, accountID uuid.UUID) ([]models.AccountDependency, error)

	// ScheduledSources returns every source on a daily or weekly schedule.
	ScheduledSources(ctx context.Context) ([]*models.Source, error)
	CreateRun(ctx context.Context, sourceID uuid.UUID, trigger models.RunTrigger, startedAt time.Time) (models.Run, error)
	CompleteRun(ctx context.Context, runID uuid.UUID, c models.RunCompletion) error
	FailRun(ctx context.Context, runID uuid.UUID, message string, completedAt time.Time) error
	SetLastRunAt(ctx context.Context, sourceID uuid.UUID, at time.Time) error

	// FingerprintLinks returns the source's discovered accounts without their encrypted details.
	FingerprintLinks(ctx context.Context, sourceID uuid.UUID) ([]models.FingerprintLink, error)
	// UpsertDiscovered stores an account by fingerprint; an imported account only records that it was seen again.
	UpsertDiscovered(ctx context.Context, sourceID uuid.UUID, a models.SealedAccount, seenAt time.Time) (isNew bool, err error)
	MarkStale(ctx context.Context, ids []uuid.UUID) error
	DeleteDiscovered(ctx context.Context, ids []uuid.UUID) error

	// StoredDependencies returns the project's dependencies whose run-as account has one of the fingerprints.
	StoredDependencies(ctx context.Context, projectID string, fingerprints []string) ([]models.StoredDependency, error)
	// UpsertDependency stores a dependency by identity. A dependency already on a managed account stays on it.
	UpsertDependency(ctx context.Context, d models.DependencyUpsert) (id uuid.UUID, isNew bool, err error)
	// DeleteStaleDependencies deletes the scope's dependencies except KeepIDs.
	DeleteStaleDependencies(ctx context.Context, scope models.DependencyPruneScope) error
}
