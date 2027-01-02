// Package useraccounttest holds the in-memory user store for unit tests and the contract every
// store.Store implementation must pass.
package useraccounttest

import (
	"context"
	"slices"
	"sync"

	"github.com/infisical/api/internal/domain/platform/useraccount/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type FakeStore struct {
	mu    sync.Mutex
	users map[string]models.Record
	keys  map[string]models.KeyMaterial
}

func NewFakeStore() *FakeStore {
	return &FakeStore{users: map[string]models.Record{}, keys: map[string]models.KeyMaterial{}}
}

// Seed stores a user as another writer (signup) would have.
func (f *FakeStore) Seed(rec models.Record, keys models.KeyMaterial) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.users[rec.ID] = rec
	f.keys[rec.ID] = keys
}

func (f *FakeStore) FindByID(_ context.Context, userID string, _ pgtx.ReadFrom) (*models.User, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.users[userID]
	if !ok {
		return nil, nil //nolint:nilnil // absent row is not an error, see store.Store
	}
	rec.AuthMethods = slices.Clone(rec.AuthMethods)
	return models.Restore(rec), nil
}

func (f *FakeStore) FindProfile(_ context.Context, userID string) (*models.Profile, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.users[userID]
	if !ok {
		return nil, nil //nolint:nilnil // absent row is not an error, see store.Store
	}
	rec.HashedPassword = nil
	return &models.Profile{User: rec, Keys: f.keys[userID]}, nil
}

func (f *FakeStore) save(user *models.User, change func(stored *models.Record, changed models.Record)) (*models.User, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	stored, ok := f.users[user.ID()]
	if !ok {
		return nil, nil //nolint:nilnil // absent row is not an error, see store.Store
	}
	change(&stored, user.Record())
	f.users[user.ID()] = stored
	return models.Restore(stored), nil
}

func (f *FakeStore) SaveName(_ context.Context, user *models.User) (*models.User, error) {
	return f.save(user, func(stored *models.Record, changed models.Record) {
		stored.FirstName, stored.LastName = changed.FirstName, changed.LastName
	})
}

func (f *FakeStore) SaveAuthMethods(_ context.Context, user *models.User) (*models.User, error) {
	return f.save(user, func(stored *models.Record, changed models.Record) {
		stored.AuthMethods = slices.Clone(changed.AuthMethods)
		if user.PasswordCleared() {
			stored.HashedPassword = nil
		}
	})
}
