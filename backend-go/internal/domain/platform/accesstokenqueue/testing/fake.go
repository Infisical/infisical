// Package accesstokenqueuetest provides the in-memory Store and the contract every Store must pass.
package accesstokenqueuetest

import (
	"context"
	"sync"
	"time"

	"github.com/infisical/api/internal/domain/platform/accesstokenqueue/store"
)

// FakeStore is an in-memory store.Store for service tests.
type FakeStore struct {
	mu       sync.Mutex
	lastUsed map[string]*time.Time
}

var _ store.Store = (*FakeStore)(nil)

func NewFakeStore() *FakeStore { return &FakeStore{lastUsed: map[string]*time.Time{}} }

// AddServiceToken registers a never-used token and returns its ID.
func (f *FakeStore) AddServiceToken(id string) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.lastUsed[id] = nil
	return id
}

func (f *FakeStore) MarkServiceTokenUsed(_ context.Context, id string, lastUsed time.Time) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if _, ok := f.lastUsed[id]; ok {
		f.lastUsed[id] = &lastUsed
	}
	return nil
}

func (f *FakeStore) FindServiceTokenLastUsed(_ context.Context, id string) (*time.Time, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.lastUsed[id], nil
}
