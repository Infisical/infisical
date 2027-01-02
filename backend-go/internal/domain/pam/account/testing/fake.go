// Package accounttest holds the in-memory account store and the contract every store must meet.
package accounttest

import (
	"context"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/account/models"
	"github.com/infisical/api/internal/domain/pam/account/store"
)

// FakeStore is an in-memory store.Store. Templates and folders it joins are registered with AddTemplate
// and AddFolder.
type FakeStore struct {
	mu        sync.Mutex
	accounts  map[uuid.UUID]models.Record
	templates map[uuid.UUID]models.Template
	folders   map[uuid.UUID]string
	stale     map[uuid.UUID]bool
}

var _ store.Store = (*FakeStore)(nil)

func NewFakeStore() *FakeStore {
	return &FakeStore{accounts: map[uuid.UUID]models.Record{}, templates: map[uuid.UUID]models.Template{},
		folders: map[uuid.UUID]string{}, stale: map[uuid.UUID]bool{}}
}

func (f *FakeStore) AddTemplate(id uuid.UUID, t models.Template) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.templates[id] = t
}

func (f *FakeStore) AddFolder(id uuid.UUID, name string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.folders[id] = name
}

func (f *FakeStore) MarkStale(id uuid.UUID) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.stale[id] = true
}

func (f *FakeStore) Create(_ context.Context, a *models.Account) (*models.Account, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r := a.Record()
	now := time.Now().UTC()
	r.CreatedAt, r.UpdatedAt = now, now
	f.accounts[r.ID] = r
	return models.Restore(r), nil
}

func (f *FakeStore) FindDetail(_ context.Context, id uuid.UUID) (*models.Detail, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r, ok := f.accounts[id]
	if !ok {
		return nil, nil
	}
	d := &models.Detail{Account: models.Restore(r), Template: f.templates[r.TemplateID], IsStale: f.stale[id]}
	if r.FolderID != nil {
		if name, ok := f.folders[*r.FolderID]; ok {
			d.FolderName = &name
		}
	}
	return d, nil
}

// Count is the number of stored accounts.
func (f *FakeStore) Count() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.accounts)
}
