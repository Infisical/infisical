// Package secretsynctest holds the in-memory store and the store contract for secret syncs.
package secretsynctest

import (
	"context"
	"slices"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/store"
)

// FakeStore keeps syncs in memory. The joined folder, environment and connection are whatever the
// model carried when it was written.
type FakeStore struct {
	mu    sync.Mutex
	syncs map[uuid.UUID]models.Record
	now   func() time.Time
}

func NewFakeStore() *FakeStore {
	return &FakeStore{syncs: map[uuid.UUID]models.Record{}, now: time.Now}
}

var _ store.Store = (*FakeStore)(nil)

func (f *FakeStore) nameTaken(rec models.Record) bool {
	for _, other := range f.syncs {
		if other.ID != rec.ID && other.ProjectID == rec.ProjectID && other.Name == rec.Name {
			return true
		}
	}
	return false
}

func (f *FakeStore) Create(_ context.Context, s *models.SecretSync) (*models.SecretSync, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec := s.Record()
	if f.nameTaken(rec) {
		return nil, store.ErrNameTaken
	}
	rec.Version = 1
	rec.CreatedAt = f.now()
	rec.UpdatedAt = rec.CreatedAt
	f.syncs[rec.ID] = rec
	return models.Restore(rec), nil
}

func (f *FakeStore) Save(_ context.Context, s *models.SecretSync) (*models.SecretSync, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec := s.Record()
	old, ok := f.syncs[rec.ID]
	if !ok {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	if f.nameTaken(rec) {
		return nil, store.ErrNameTaken
	}
	rec.CreatedAt = old.CreatedAt
	rec.Version = old.Version
	rec.UpdatedAt = f.now()
	f.syncs[rec.ID] = rec
	return models.Restore(rec), nil
}

func (f *FakeStore) SaveJob(_ context.Context, s *models.SecretSync, kind models.JobKind) (*models.SecretSync, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec := s.Record()
	stored, ok := f.syncs[rec.ID]
	if !ok {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	switch kind {
	case models.JobSync:
		stored.Sync = rec.Sync
		stored.LastSyncResult = rec.LastSyncResult
	case models.JobImport:
		stored.Import = rec.Import
	case models.JobRemove:
		stored.Remove = rec.Remove
	}
	stored.UpdatedAt = f.now()
	f.syncs[rec.ID] = stored
	return models.Restore(stored), nil
}

func (f *FakeStore) FindByID(_ context.Context, id uuid.UUID) (*models.SecretSync, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.syncs[id]
	if !ok {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	return models.Restore(rec), nil
}

func (f *FakeStore) FindByName(_ context.Context, projectID, name string) (*models.SecretSync, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, rec := range f.syncs {
		if rec.ProjectID == projectID && rec.Name == name {
			return models.Restore(rec), nil
		}
	}
	return nil, nil //nolint:nilnil // absent row is not an error, see Store
}

func (f *FakeStore) collect(keep func(models.Record) bool) []*models.SecretSync {
	f.mu.Lock()
	defer f.mu.Unlock()
	var recs []models.Record
	for _, rec := range f.syncs {
		if keep(rec) {
			recs = append(recs, rec)
		}
	}
	slices.SortFunc(recs, func(a, b models.Record) int { return b.CreatedAt.Compare(a.CreatedAt) })
	out := make([]*models.SecretSync, len(recs))
	for i, rec := range recs {
		out[i] = models.Restore(rec)
	}
	return out
}

func (f *FakeStore) List(_ context.Context, filter store.Filter) ([]*models.SecretSync, error) {
	return f.collect(func(rec models.Record) bool {
		if filter.ProjectID != "" && rec.ProjectID != filter.ProjectID {
			return false
		}
		if filter.Destination != "" && rec.Destination != filter.Destination {
			return false
		}
		if filter.FolderIDs != nil && (rec.FolderID == nil || !slices.Contains(filter.FolderIDs, *rec.FolderID)) {
			return false
		}
		return true
	}), nil
}

func (f *FakeStore) ListByDestinationAndOrg(_ context.Context, destination models.Destination, orgID uuid.UUID) ([]*models.SecretSync, error) {
	return f.collect(func(rec models.Record) bool {
		return rec.Destination == destination && rec.Connection.OrgID == orgID
	}), nil
}

func (f *FakeStore) Delete(_ context.Context, id uuid.UUID) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.syncs, id)
	return nil
}

func (f *FakeStore) CountByOrg(_ context.Context, orgID uuid.UUID) (int, error) {
	return len(f.collect(func(rec models.Record) bool { return rec.Connection.OrgID == orgID })), nil
}

func (f *FakeStore) CountByProject(_ context.Context, projectID string) (int, error) {
	return len(f.collect(func(rec models.Record) bool { return rec.ProjectID == projectID })), nil
}

// Snapshot returns every stored sync, so a test can assert a rejected call changed nothing.
func (f *FakeStore) Snapshot() map[uuid.UUID]models.Record {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make(map[uuid.UUID]models.Record, len(f.syncs))
	for id, rec := range f.syncs {
		out[id] = rec
	}
	return out
}
