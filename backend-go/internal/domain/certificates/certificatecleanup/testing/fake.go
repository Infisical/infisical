// Package certificatecleanuptest holds an in-memory cleanup config store and the contract every store meets.
package certificatecleanuptest

import (
	"context"
	"maps"
	"sync"
	"time"

	"github.com/infisical/api/internal/domain/certificates/certificatecleanup/models"
	"github.com/infisical/api/internal/domain/certificates/certificatecleanup/store"
)

type FakeStore struct {
	mu        sync.Mutex
	byProject map[string]models.Record
}

func NewFakeStore() *FakeStore { return &FakeStore{byProject: map[string]models.Record{}} }

var _ store.Store = (*FakeStore)(nil)

func (f *FakeStore) FindByProjectID(_ context.Context, projectID string) (*models.Config, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r, ok := f.byProject[projectID]
	if !ok {
		return nil, nil
	}
	return models.RestoreConfig(r), nil
}

func (f *FakeStore) FindByProjectIDForUpdate(ctx context.Context, projectID string) (*models.Config, error) {
	return f.FindByProjectID(ctx, projectID)
}

func (f *FakeStore) Create(_ context.Context, c *models.Config) (*models.Config, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r := c.Record()
	r.CreatedAt, r.UpdatedAt = time.Now(), time.Now()
	f.byProject[r.ProjectID] = r
	return models.RestoreConfig(r), nil
}

func (f *FakeStore) UpdateSettings(_ context.Context, c *models.Config) (*models.Config, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	next := c.Record()
	r, ok := f.byProject[next.ProjectID]
	if !ok || r.ID != next.ID {
		return nil, nil
	}
	r.IsEnabled, r.PostExpiryRetentionDays, r.SkipCertsWithActiveSyncs = next.IsEnabled, next.PostExpiryRetentionDays, next.SkipCertsWithActiveSyncs
	r.UpdatedAt = time.Now()
	f.byProject[r.ProjectID] = r
	return models.RestoreConfig(r), nil
}

// Snapshot returns a function restoring the configs as they are now, for pgtx.NewInMemoryRunner.
func (f *FakeStore) Snapshot() func() {
	f.mu.Lock()
	defer f.mu.Unlock()
	saved := maps.Clone(f.byProject)
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.byProject = saved
	}
}
