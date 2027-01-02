// Package legacypkialerttest provides an in-memory legacy PKI alert store and its contract.
package legacypkialerttest

import (
	"context"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/legacypkialert/models"
	"github.com/infisical/api/internal/domain/certificates/legacypkialert/store"
)

type FakeStore struct {
	mu     sync.Mutex
	alerts map[uuid.UUID]models.Alert
}

func NewFakeStore() *FakeStore { return &FakeStore{alerts: map[uuid.UUID]models.Alert{}} }

var _ store.Store = (*FakeStore)(nil)

func (f *FakeStore) Len() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.alerts)
}

func (f *FakeStore) FindByID(_ context.Context, id uuid.UUID) (*models.Alert, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	a, ok := f.alerts[id]
	if !ok {
		return nil, nil //nolint:nilnil // absent alert
	}
	return &a, nil
}

func (f *FakeStore) Create(_ context.Context, a models.Alert) (*models.Alert, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	a.ID = uuid.New()
	a.CreatedAt = time.Now().UTC()
	a.UpdatedAt = a.CreatedAt
	f.alerts[a.ID] = a
	return &a, nil
}

func (f *FakeStore) Update(_ context.Context, id uuid.UUID, c models.Changes) (*models.Alert, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	a, ok := f.alerts[id]
	if !ok {
		return nil, nil //nolint:nilnil // absent alert
	}
	a = a.Apply(c)
	a.UpdatedAt = time.Now().UTC()
	f.alerts[id] = a
	return &a, nil
}

func (f *FakeStore) Delete(_ context.Context, id uuid.UUID) (*models.Alert, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	a, ok := f.alerts[id]
	if !ok {
		return nil, nil //nolint:nilnil // absent alert
	}
	delete(f.alerts, id)
	return &a, nil
}
