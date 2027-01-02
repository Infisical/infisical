// Package integrationauthtest holds the in-memory integration auth store and the store contract.
package integrationauthtest

import (
	"context"
	"maps"
	"sort"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/integrationauth/models"
)

// FakeStore keeps integration authorizations in memory.
type FakeStore struct {
	mu    sync.Mutex
	rows  map[string]models.IntegrationAuth
	clock time.Time
}

func NewFakeStore() *FakeStore {
	return &FakeStore{rows: map[string]models.IntegrationAuth{}, clock: time.Date(2024, 1, 1, 0, 0, 0, 0, time.UTC)}
}

func clone(a models.IntegrationAuth) models.IntegrationAuth {
	a.Metadata = maps.Clone(a.Metadata)
	return a
}

// Seed adds a row as stored.
func (f *FakeStore) Seed(a *models.IntegrationAuth) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.rows[a.ID] = clone(*a)
}

// All returns every row, ordered by ID.
func (f *FakeStore) All() []models.IntegrationAuth {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]models.IntegrationAuth, 0, len(f.rows))
	for _, r := range f.rows {
		out = append(out, clone(r))
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out
}

func (f *FakeStore) tick() time.Time {
	f.clock = f.clock.Add(time.Second)
	return f.clock
}

func (f *FakeStore) FindByID(_ context.Context, id string) (*models.IntegrationAuth, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r, ok := f.rows[id]
	if !ok {
		return nil, nil
	}
	c := clone(r)
	return &c, nil
}

func (f *FakeStore) CountByProject(_ context.Context, projectID string) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, r := range f.rows {
		if r.ProjectID == projectID {
			n++
		}
	}
	return n, nil
}

func (f *FakeStore) Create(_ context.Context, a *models.IntegrationAuth) (*models.IntegrationAuth, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	c := clone(*a)
	if c.ID == "" {
		c.ID = uuid.NewString()
	}
	now := f.tick()
	if c.CreatedAt.IsZero() {
		c.CreatedAt = now
	}
	if c.UpdatedAt.IsZero() {
		c.UpdatedAt = now
	}
	f.rows[c.ID] = c
	out := clone(c)
	return &out, nil
}

func (f *FakeStore) Save(_ context.Context, a *models.IntegrationAuth) (*models.IntegrationAuth, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	old, ok := f.rows[a.ID]
	if !ok {
		return nil, nil
	}
	c := clone(*a)
	c.ProjectID, c.CreatedAt, c.UpdatedAt = old.ProjectID, old.CreatedAt, f.tick()
	f.rows[c.ID] = c
	out := clone(c)
	return &out, nil
}

func (f *FakeStore) Delete(_ context.Context, id string) (*models.IntegrationAuth, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r, ok := f.rows[id]
	if !ok {
		return nil, nil
	}
	delete(f.rows, id)
	return &r, nil
}

func (f *FakeStore) DeleteByIntegration(_ context.Context, projectID, integration string) ([]models.IntegrationAuth, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := []models.IntegrationAuth{}
	for id, r := range f.rows {
		if r.ProjectID == projectID && r.Integration == integration {
			out = append(out, r)
			delete(f.rows, id)
		}
	}
	return out, nil
}
