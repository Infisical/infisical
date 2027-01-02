// Package deviceposturetest holds the in-memory device verification store and the contract every store must meet.
package deviceposturetest

import (
	"context"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/deviceposture/models"
	"github.com/infisical/api/internal/domain/pam/deviceposture/store"
)

type FakeStore struct {
	mu   sync.Mutex
	rows map[uuid.UUID]models.Record
}

var _ store.Store = (*FakeStore)(nil)

func NewFakeStore() *FakeStore { return &FakeStore{rows: map[uuid.UUID]models.Record{}} }

func (f *FakeStore) Create(_ context.Context, v *models.Verification) (*models.Verification, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r := v.Record()
	for _, existing := range f.rows {
		if r.Code != nil && existing.Code != nil && *existing.Code == *r.Code {
			return nil, store.ErrCodeTaken
		}
	}
	r.CreatedAt = time.Now().UTC()
	f.rows[r.ID] = r
	return models.Restore(&r), nil
}

func (f *FakeStore) FindByID(_ context.Context, id uuid.UUID) (*models.Verification, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r, ok := f.rows[id]
	if !ok {
		return nil, nil
	}
	return models.Restore(&r), nil
}

func (f *FakeStore) Count() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.rows)
}
