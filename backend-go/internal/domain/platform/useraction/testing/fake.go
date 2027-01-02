// Package useractiontest holds the in-memory user action store and the contract every store.Store must pass.
package useractiontest

import (
	"context"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/useraction/models"
)

type FakeStore struct {
	mu      sync.Mutex
	actions []models.UserAction
}

func NewFakeStore() *FakeStore { return &FakeStore{} }

func (f *FakeStore) Count() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.actions)
}

func (f *FakeStore) Find(_ context.Context, userID, action string) (*models.UserAction, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, a := range f.actions {
		if a.UserID == userID && a.Action == action {
			return &a, nil
		}
	}
	return nil, nil //nolint:nilnil // absent row is not an error, see store.Store
}

func (f *FakeStore) Insert(_ context.Context, userID, action string) (*models.UserAction, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	now := time.Now()
	a := models.UserAction{ID: uuid.NewString(), UserID: userID, Action: action, CreatedAt: now, UpdatedAt: now}
	f.actions = append(f.actions, a)
	return &a, nil
}
