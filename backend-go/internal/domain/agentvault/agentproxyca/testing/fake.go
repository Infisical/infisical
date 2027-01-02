// Package agentproxycatest holds the in-memory Store and the contract both Stores must meet.
package agentproxycatest

import (
	"context"
	"sync"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/agentvault/agentproxyca/models"
	"github.com/infisical/api/internal/domain/agentvault/agentproxyca/store"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type FakeStore struct {
	mu      sync.Mutex
	configs map[uuid.UUID]models.Config
}

var _ store.Store = (*FakeStore)(nil)

func NewFakeStore() *FakeStore { return &FakeStore{configs: map[uuid.UUID]models.Config{}} }

func (f *FakeStore) FindByOrg(_ context.Context, orgID uuid.UUID, _ pgtx.ReadFrom) (*models.Config, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	config, ok := f.configs[orgID]
	if !ok {
		return nil, nil //nolint:nilnil // absent row is not an error, see store.Store
	}
	return &config, nil
}

func (f *FakeStore) Create(_ context.Context, config *models.Config) (*models.Config, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if _, exists := f.configs[config.OrgID]; exists {
		return nil, errutil.DatabaseErr("Failed to create agent proxy config")
	}
	stored := *config
	stored.ID = uuid.New()
	f.configs[config.OrgID] = stored
	return &stored, nil
}

func (f *FakeStore) LockOrgInit(context.Context, uuid.UUID) error { return nil }

// Count is the number of stored root CAs.
func (f *FakeStore) Count() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.configs)
}

// Snapshot returns a function that restores the current state, for pgtx.NewInMemoryRunner.
func (f *FakeStore) Snapshot() func() {
	f.mu.Lock()
	saved := make(map[uuid.UUID]models.Config, len(f.configs))
	for k, v := range f.configs {
		saved[k] = v
	}
	f.mu.Unlock()
	return func() {
		f.mu.Lock()
		f.configs = saved
		f.mu.Unlock()
	}
}
