// Package appconnproviderstest holds the in-memory store and the contract every store must meet.
package appconnproviderstest

import (
	"bytes"
	"context"
	"sync"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
)

type FakeStore struct {
	mu   sync.Mutex
	rows map[uuid.UUID]models.Record
}

func NewFakeStore() *FakeStore { return &FakeStore{rows: map[uuid.UUID]models.Record{}} }

// Seed stores a connection as the owning capability would have created it.
func (f *FakeStore) Seed(rec models.Record) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec.EncryptedCredentials = bytes.Clone(rec.EncryptedCredentials)
	f.rows[rec.ID] = rec
}

func (f *FakeStore) FindByID(_ context.Context, id uuid.UUID) (*models.Connection, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.rows[id]
	if !ok {
		return nil, nil //nolint:nilnil // absent row is not an error, see store.Store
	}
	rec.EncryptedCredentials = bytes.Clone(rec.EncryptedCredentials)
	return models.Restore(rec), nil
}

func (f *FakeStore) ReplaceCredentials(_ context.Context, id uuid.UUID, encrypted, ifCurrent []byte) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.rows[id]
	if !ok || (ifCurrent != nil && !bytes.Equal(rec.EncryptedCredentials, ifCurrent)) {
		return false, nil
	}
	rec.EncryptedCredentials = bytes.Clone(encrypted)
	f.rows[id] = rec
	return true, nil
}
