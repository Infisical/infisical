// Package secretfoldertest holds the in-memory folder store and the store contract.
package secretfoldertest

import (
	"context"
	"sort"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretfolder/models"
)

type version struct {
	id       uuid.UUID
	folderID uuid.UUID
	number   int
}

// FakeStore is an in-memory store.Store. It knows nothing about environments, so every
// environment counts as active.
type FakeStore struct {
	mu       sync.Mutex
	folders  map[uuid.UUID]models.Record
	order    []uuid.UUID
	versions []version
	Commits  []models.Commit
	now      time.Time
}

func NewFakeStore() *FakeStore {
	return &FakeStore{folders: map[uuid.UUID]models.Record{}, now: time.Date(2025, 1, 1, 0, 0, 0, 0, time.UTC)}
}

// Snapshot captures the state so pgtx.NewInMemoryRunner can roll it back.
func (f *FakeStore) Snapshot() func() {
	f.mu.Lock()
	defer f.mu.Unlock()
	folders := make(map[uuid.UUID]models.Record, len(f.folders))
	for k, v := range f.folders {
		folders[k] = v
	}
	order := append([]uuid.UUID(nil), f.order...)
	versions := append([]version(nil), f.versions...)
	commits := append([]models.Commit(nil), f.Commits...)
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.folders, f.order, f.versions, f.Commits = folders, order, versions, commits
	}
}

// AddRoot stores a root folder for envID, as creating an environment does.
func (f *FakeStore) AddRoot(envID uuid.UUID) *models.Folder {
	f.mu.Lock()
	defer f.mu.Unlock()
	v, reserved := 1, false
	rec := models.Record{ID: uuid.New(), Name: "root", Version: &v, EnvID: envID, IsReserved: &reserved, CreatedAt: f.tick(), UpdatedAt: f.now}
	f.folders[rec.ID] = rec
	f.order = append(f.order, rec.ID)
	return models.Restore(rec)
}

// SetLastSecretModified records a secret write in the folder.
func (f *FakeStore) SetLastSecretModified(id uuid.UUID, t time.Time) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec := f.folders[id]
	rec.LastSecretModified = &t
	f.folders[id] = rec
}

func (f *FakeStore) tick() time.Time {
	f.now = f.now.Add(time.Second)
	return f.now
}

func (f *FakeStore) find(match func(models.Record) bool) []*models.Folder {
	out := []*models.Folder{}
	for _, id := range f.order {
		if rec := f.folders[id]; match(rec) {
			out = append(out, models.Restore(rec))
		}
	}
	return out
}

func first(folders []*models.Folder) *models.Folder {
	if len(folders) == 0 {
		return nil
	}
	return folders[0]
}

func reserved(rec models.Record) bool { return rec.IsReserved != nil && *rec.IsReserved }

func childOf(rec models.Record, envID, parentID uuid.UUID) bool {
	return rec.EnvID == envID && rec.ParentID != nil && *rec.ParentID == parentID
}

func (f *FakeStore) ListByEnv(_ context.Context, envID uuid.UUID) ([]*models.Folder, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.find(func(r models.Record) bool { return r.EnvID == envID }), nil
}

func (f *FakeStore) FindByID(_ context.Context, id uuid.UUID) (*models.Folder, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return first(f.find(func(r models.Record) bool { return r.ID == id })), nil
}

func (f *FakeStore) FindChildByName(_ context.Context, envID, parentID uuid.UUID, name string, includeReserved bool) (*models.Folder, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return first(f.find(func(r models.Record) bool {
		return childOf(r, envID, parentID) && r.Name == name && (includeReserved || !reserved(r))
	})), nil
}

func (f *FakeStore) FindChildByID(_ context.Context, envID, parentID, id uuid.UUID) (*models.Folder, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return first(f.find(func(r models.Record) bool { return childOf(r, envID, parentID) && r.ID == id && !reserved(r) })), nil
}

func (f *FakeStore) ListChildren(_ context.Context, envID, parentID uuid.UUID, descending bool) ([]*models.Folder, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := f.find(func(r models.Record) bool { return childOf(r, envID, parentID) && !reserved(r) })
	sort.SliceStable(out, func(i, j int) bool {
		if descending {
			return out[i].Name() > out[j].Name()
		}
		return out[i].Name() < out[j].Name()
	})
	return out, nil
}

func (f *FakeStore) HasChildren(_ context.Context, folderID uuid.UUID) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.find(func(r models.Record) bool { return r.ParentID != nil && *r.ParentID == folderID })) > 0, nil
}

func (f *FakeStore) CountByEnv(_ context.Context, envID uuid.UUID) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.find(func(r models.Record) bool { return r.EnvID == envID && r.ParentID != nil && !reserved(r) })), nil
}

func (f *FakeStore) Create(_ context.Context, folder *models.Folder) (*models.Folder, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec := folder.Record()
	rec.CreatedAt = f.tick()
	rec.UpdatedAt = rec.CreatedAt
	f.folders[rec.ID] = rec
	f.order = append(f.order, rec.ID)
	return models.Restore(rec), nil
}

func (f *FakeStore) Save(_ context.Context, folder *models.Folder) (*models.Folder, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.folders[folder.ID()]
	if !ok {
		return nil, nil
	}
	next := folder.Record()
	rec.Name, rec.Description, rec.UpdatedAt = next.Name, next.Description, f.tick()
	v := 1
	if rec.Version != nil {
		v = *rec.Version + 1
	}
	rec.Version = &v
	f.folders[rec.ID] = rec
	return models.Restore(rec), nil
}

func (f *FakeStore) Delete(_ context.Context, id uuid.UUID) (*models.Folder, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.folders[id]
	if !ok {
		return nil, nil
	}
	delete(f.folders, id)
	for i, o := range f.order {
		if o == id {
			f.order = append(f.order[:i:i], f.order[i+1:]...)
			break
		}
	}
	return models.Restore(rec), nil
}

func (f *FakeStore) CreateVersion(_ context.Context, folder *models.Folder) (uuid.UUID, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 1
	if v := folder.Record().Version; v != nil {
		n = *v
	}
	id := uuid.New()
	f.versions = append(f.versions, version{id: id, folderID: folder.ID(), number: n})
	return id, nil
}

func (f *FakeStore) LatestVersionID(_ context.Context, folderID uuid.UUID) (*uuid.UUID, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var latest *version
	for i := range f.versions {
		if v := &f.versions[i]; v.folderID == folderID && (latest == nil || v.number >= latest.number) {
			latest = v
		}
	}
	if latest == nil {
		return nil, nil
	}
	return &latest.id, nil
}

func (f *FakeStore) CreateCommit(_ context.Context, commit models.Commit) (uuid.UUID, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.Commits = append(f.Commits, commit)
	return uuid.New(), nil
}

func (f *FakeStore) LockForUpdate(context.Context, []uuid.UUID) error         { return nil }
func (f *FakeStore) LockEnvironmentCreation(context.Context, uuid.UUID) error { return nil }
