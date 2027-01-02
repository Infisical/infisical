// Package secretstest provides the in-memory Store and the contract every Store must pass.
package secretstest

import (
	"context"
	"sort"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secrets/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secrets/store"
)

// FakeStore is an in-memory store.Store for service tests.
type FakeStore struct {
	mu       sync.Mutex
	secrets  map[uuid.UUID]models.Record
	versions []models.Version
	now      time.Time
}

var _ store.Store = (*FakeStore)(nil)

func NewFakeStore() *FakeStore {
	return &FakeStore{secrets: map[uuid.UUID]models.Record{}, now: time.Date(2025, 1, 1, 0, 0, 0, 0, time.UTC)}
}

func (f *FakeStore) tick() time.Time {
	f.now = f.now.Add(time.Millisecond)
	return f.now
}

func (f *FakeStore) Create(_ context.Context, secret *models.Secret, actor models.Actor) (*models.Secret, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec := secret.Record()
	rec.CreatedAt = f.tick()
	rec.UpdatedAt = rec.CreatedAt
	f.secrets[rec.ID] = rec
	f.versions = append(f.versions, models.Version{ID: uuid.New(), SecretID: rec.ID, Secret: rec, Actor: actor})
	return models.Restore(rec), nil
}

func matches(rec models.Record, key store.Key) bool {
	if rec.FolderID != key.FolderID || rec.Key != key.Key || rec.Type != key.Type {
		return false
	}
	if key.Type == models.TypePersonal {
		return rec.UserID != nil && key.UserID != nil && *rec.UserID == *key.UserID
	}
	return true
}

func (f *FakeStore) Find(_ context.Context, key store.Key) (*models.Secret, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, rec := range f.secrets {
		if matches(rec, key) {
			return models.Restore(rec), nil
		}
	}
	return nil, nil //nolint:nilnil // absent row is not an error, see Store
}

func (f *FakeStore) FindByID(_ context.Context, id uuid.UUID) (*models.Secret, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if rec, ok := f.secrets[id]; ok {
		return models.Restore(rec), nil
	}
	return nil, nil //nolint:nilnil // absent row is not an error, see Store
}

func (f *FakeStore) Save(_ context.Context, secret *models.Secret, actor models.Actor) (*models.Secret, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec := secret.Record()
	stored, ok := f.secrets[rec.ID]
	if !ok {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	rec.CreatedAt = stored.CreatedAt
	rec.UpdatedAt = f.tick()
	f.secrets[rec.ID] = rec
	f.versions = append(f.versions, models.Version{ID: uuid.New(), SecretID: rec.ID, Secret: rec, Actor: actor})
	return models.Restore(rec), nil
}

func (f *FakeStore) Delete(_ context.Context, key store.Key) ([]*models.Secret, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var deleted []*models.Secret
	for id, rec := range f.secrets {
		overrideOfShared := key.Type == models.TypeShared && rec.FolderID == key.FolderID && rec.Key == key.Key
		if matches(rec, key) || overrideOfShared {
			delete(f.secrets, id)
			deleted = append(deleted, models.Restore(rec))
		}
	}
	return deleted, nil
}

func (f *FakeStore) Versions(_ context.Context, secretID uuid.UUID) ([]models.Version, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []models.Version
	for _, v := range f.versions {
		if v.SecretID == secretID {
			out = append(out, v)
		}
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].Secret.Version > out[j].Secret.Version })
	return out, nil
}

// Snapshot captures the fake's state; the returned func puts it back. Pass it to pgtx.NewInMemoryRunner.
func (f *FakeStore) Snapshot() func() {
	f.mu.Lock()
	defer f.mu.Unlock()
	secrets := make(map[uuid.UUID]models.Record, len(f.secrets))
	for id, rec := range f.secrets {
		secrets[id] = rec
	}
	versions := append([]models.Version(nil), f.versions...)
	now := f.now
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.secrets, f.versions, f.now = secrets, versions, now
	}
}
