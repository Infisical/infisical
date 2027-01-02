// Package secretrotationtest provides the in-memory Store and the contract every Store must pass.
package secretrotationtest

import (
	"context"
	"sort"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretrotation/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretrotation/store"
)

// FakeStore is an in-memory store.Store for service tests.
type FakeStore struct {
	mu        sync.Mutex
	rotations map[uuid.UUID]models.Record
	mappings  map[uuid.UUID][]uuid.UUID
	seq       int
}

var _ store.Store = (*FakeStore)(nil)

func NewFakeStore() *FakeStore {
	return &FakeStore{rotations: map[uuid.UUID]models.Record{}, mappings: map[uuid.UUID][]uuid.UUID{}, seq: 0}
}

// tick returns strictly increasing times so creation order is stable without sleeping.
func (f *FakeStore) tick() time.Time {
	f.seq++
	return time.Unix(0, 0).Add(time.Duration(f.seq) * time.Millisecond)
}

// Snapshot copies the state so a test can assert a rejected call changed nothing.
func (f *FakeStore) Snapshot() map[uuid.UUID]models.Record {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make(map[uuid.UUID]models.Record, len(f.rotations))
	for id, rec := range f.rotations {
		out[id] = rec
	}
	return out
}

func (f *FakeStore) Create(_ context.Context, rotation *models.Rotation) (*models.Rotation, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec := rotation.Record()
	if f.nameTaken(rec) {
		return nil, store.ErrNameTaken
	}
	rec.CreatedAt = f.tick()
	rec.UpdatedAt = rec.CreatedAt
	f.rotations[rec.ID] = rec
	return models.Restore(rec), nil
}

func (f *FakeStore) FindByID(_ context.Context, id uuid.UUID) (*models.Rotation, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if rec, ok := f.rotations[id]; ok {
		return models.Restore(rec), nil
	}
	return nil, nil //nolint:nilnil // see store.Store
}

func (f *FakeStore) FindByName(_ context.Context, folderID uuid.UUID, name string) (*models.Rotation, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, rec := range f.rotations {
		if rec.Location.FolderID == folderID && rec.Name == name {
			return models.Restore(rec), nil
		}
	}
	return nil, nil //nolint:nilnil // see store.Store
}

func (f *FakeStore) sorted(keep func(models.Record) bool, less func(a, b models.Record) bool) []*models.Rotation {
	var recs []models.Record
	for _, rec := range f.rotations {
		if keep(rec) {
			recs = append(recs, rec)
		}
	}
	sort.Slice(recs, func(i, j int) bool { return less(recs[i], recs[j]) })
	out := make([]*models.Rotation, len(recs))
	for i := range recs {
		out[i] = models.Restore(recs[i])
	}
	return out
}

func byCreation(a, b models.Record) bool { return a.CreatedAt.Before(b.CreatedAt) }

func (f *FakeStore) ListByProject(_ context.Context, projectID string, rotationType *models.Type) ([]*models.Rotation, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.sorted(func(rec models.Record) bool {
		return rec.Location.ProjectID == projectID && (rotationType == nil || rec.Type == *rotationType)
	}, byCreation), nil
}

func (f *FakeStore) CountByProject(_ context.Context, projectID string) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	count := 0
	for _, rec := range f.rotations {
		if rec.Location.ProjectID == projectID {
			count++
		}
	}
	return count, nil
}

func (f *FakeStore) ListDue(_ context.Context, rotateBy time.Time) ([]*models.Rotation, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.sorted(func(rec models.Record) bool {
		return rec.IsAutoRotationEnabled && rec.NextRotationAt != nil && !rec.NextRotationAt.After(rotateBy)
	}, func(a, b models.Record) bool { return a.NextRotationAt.Before(*b.NextRotationAt) }), nil
}

func (f *FakeStore) Save(_ context.Context, rotation *models.Rotation) (*models.Rotation, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec := rotation.Record()
	stored, ok := f.rotations[rec.ID]
	if !ok {
		return nil, nil //nolint:nilnil // see store.Store
	}
	if f.nameTaken(rec) {
		return nil, store.ErrNameTaken
	}
	rec.CreatedAt = stored.CreatedAt
	rec.UpdatedAt = f.tick()
	f.rotations[rec.ID] = rec
	return models.Restore(rec), nil
}

func (f *FakeStore) Delete(_ context.Context, id uuid.UUID) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.rotations, id)
	delete(f.mappings, id)
	return nil
}

func (f *FakeStore) AddSecretMappings(_ context.Context, rotationID uuid.UUID, secretIDs []uuid.UUID) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.mappings[rotationID] = append(f.mappings[rotationID], secretIDs...)
	return nil
}

func (f *FakeStore) MappedSecretIDs(_ context.Context, rotationID uuid.UUID) ([]uuid.UUID, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]uuid.UUID(nil), f.mappings[rotationID]...), nil
}

func (f *FakeStore) nameTaken(rec models.Record) bool {
	for id, other := range f.rotations {
		if id != rec.ID && other.Location.FolderID == rec.Location.FolderID && other.Name == rec.Name {
			return true
		}
	}
	return false
}

// LockFolder is a no-op: the fake runs one transaction at a time.
func (f *FakeStore) LockFolder(context.Context, uuid.UUID) error { return nil }

func (f *FakeStore) ExistingIDs(_ context.Context, ids []uuid.UUID) (map[string]bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	existing := map[string]bool{}
	for _, id := range ids {
		if _, ok := f.rotations[id]; ok {
			existing[id.String()] = true
		}
	}
	return existing, nil
}
