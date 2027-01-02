// Package integrationtest holds the in-memory integration store and the store contract.
package integrationtest

import (
	"context"
	"sync"
	"time"

	"github.com/infisical/api/internal/domain/secretsmanager/integration/models"
)

// FakeStore keeps integrations in memory. Seed adds rows the way a migration or the old create
// route would have.
type FakeStore struct {
	mu    sync.Mutex
	rows  map[string]models.Integration
	clock time.Time
}

func NewFakeStore() *FakeStore {
	return &FakeStore{rows: map[string]models.Integration{}, clock: time.Date(2024, 1, 1, 0, 0, 0, 0, time.UTC)}
}

func (f *FakeStore) Seed(in *models.Integration) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.rows[in.ID] = copyOf(in)
}

func copyOf(in *models.Integration) models.Integration {
	c := *in
	if in.Metadata != nil {
		c.Metadata = make(map[string]any, len(in.Metadata))
		for k, v := range in.Metadata {
			c.Metadata[k] = v
		}
	}
	return c
}

func (f *FakeStore) FindByID(_ context.Context, id string) (*models.Integration, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r, ok := f.rows[id]
	if !ok {
		return nil, nil //nolint:nilnil // absent row is not an error
	}
	c := copyOf(&r)
	return &c, nil
}

func (f *FakeStore) SaveTarget(_ context.Context, in *models.Integration) (*models.Integration, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r, ok := f.rows[in.ID]
	if !ok {
		return nil, nil //nolint:nilnil // absent row is not an error
	}
	f.clock = f.clock.Add(time.Second)
	r.Environment, r.SecretPath, r.IsActive = in.Environment, in.SecretPath, in.IsActive
	r.App, r.AppID, r.TargetEnvironment, r.Owner = in.App, in.AppID, in.TargetEnvironment, in.Owner
	r.Region, r.Path, r.Metadata, r.UpdatedAt = in.Region, in.Path, in.Metadata, f.clock
	f.rows[in.ID] = copyOf(&r)
	return &r, nil
}

func (f *FakeStore) Delete(_ context.Context, id string) (*models.Integration, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r, ok := f.rows[id]
	if !ok {
		return nil, nil //nolint:nilnil // absent row is not an error
	}
	delete(f.rows, id)
	return &r, nil
}
