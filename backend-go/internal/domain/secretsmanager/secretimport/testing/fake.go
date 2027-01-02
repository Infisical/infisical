// Package secretimporttest holds the in-memory secret import store and its contract.
package secretimporttest

import (
	"context"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretimport/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretimport/store"
)

type FakeStore struct {
	mu      sync.Mutex
	imports map[uuid.UUID]models.Record
	sources map[uuid.UUID]store.SourceEnv
}

func NewFakeStore() *FakeStore {
	return &FakeStore{imports: map[uuid.UUID]models.Record{}, sources: map[uuid.UUID]store.SourceEnv{}}
}

// AddSource registers a live environment imports can read from.
func (f *FakeStore) AddSource(env store.SourceEnv) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.sources[env.ID] = env
}

// Record returns the stored record of an import.
func (f *FakeStore) Record(id uuid.UUID) models.Record {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.imports[id]
}

// Put stores a record as is, for states the service cannot create such as a reserved import.
func (f *FakeStore) Put(rec models.Record) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.imports[rec.ID] = rec
	return nil
}

// Snapshot saves the imports and returns a function restoring them.
func (f *FakeStore) Snapshot() func() {
	f.mu.Lock()
	defer f.mu.Unlock()
	saved := make(map[uuid.UUID]models.Record, len(f.imports))
	for k, v := range f.imports {
		saved[k] = v
	}
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.imports = saved
	}
}

func (f *FakeStore) inFolder(folderID uuid.UUID) []models.Record {
	var out []models.Record
	for _, r := range f.imports {
		if r.FolderID == folderID {
			out = append(out, r)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Position < out[j].Position })
	return out
}

func (f *FakeStore) FindByID(_ context.Context, id uuid.UUID) (*models.Import, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if r, ok := f.imports[id]; ok {
		return models.Restore(r), nil
	}
	return nil, nil
}

func (f *FakeStore) FindInFolder(_ context.Context, folderID, id uuid.UUID) (*models.Import, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if r, ok := f.imports[id]; ok && r.FolderID == folderID {
		return models.Restore(r), nil
	}
	return nil, nil
}

func (f *FakeStore) FindReading(_ context.Context, folderID, sourceEnv uuid.UUID, sourcePath string) (*models.Import, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, r := range f.inFolder(folderID) {
		if r.ImportEnv == sourceEnv && r.ImportPath == sourcePath {
			return models.Restore(r), nil
		}
	}
	return nil, nil
}

func (f *FakeStore) List(_ context.Context, filter store.ListFilter) ([]store.Listed, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := []store.Listed{}
	for _, r := range f.inFolder(filter.FolderID) {
		src, ok := f.sources[r.ImportEnv]
		if !ok || (filter.Search != "" && !strings.Contains(strings.ToLower(r.ImportPath), strings.ToLower(filter.Search))) ||
			(filter.ExcludeReplication && models.Restore(r).IsReplication()) {
			continue
		}
		out = append(out, store.Listed{Import: models.Restore(r), Source: src})
	}
	if filter.Limit > 0 {
		start := min(filter.Offset, len(out))
		out = out[start:min(start+filter.Limit, len(out))]
	}
	return out, nil
}

func (f *FakeStore) ListReadable(_ context.Context, folderIDs []uuid.UUID) ([]store.Listed, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := []store.Listed{}
	for _, r := range f.imports {
		src, ok := f.sources[r.ImportEnv]
		if ok && slices.Contains(folderIDs, r.FolderID) && !models.Restore(r).IsReplication() {
			out = append(out, store.Listed{Import: models.Restore(r), Source: src})
		}
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].Import.Position() < out[j].Import.Position() })
	return out, nil
}

func (f *FakeStore) FindManyWithSource(_ context.Context, ids []uuid.UUID) ([]store.Listed, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := []store.Listed{}
	for _, id := range ids {
		r, found := f.imports[id]
		src, live := f.sources[r.ImportEnv]
		if found && live {
			src.ProjectName = nil
			out = append(out, store.Listed{Import: models.Restore(r), Source: src})
		}
	}
	return out, nil
}

func (f *FakeStore) ListAllInFolder(_ context.Context, folderID uuid.UUID) ([]*models.Import, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := []*models.Import{}
	for _, r := range f.inFolder(folderID) {
		out = append(out, models.Restore(r))
	}
	return out, nil
}

func (f *FakeStore) CountInFolder(_ context.Context, folderID uuid.UUID) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, r := range f.inFolder(folderID) {
		if _, live := f.sources[r.ImportEnv]; live && !models.Restore(r).IsReserved() {
			n++
		}
	}
	return n, nil
}

func (f *FakeStore) LastPosition(_ context.Context, folderID uuid.UUID) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	last := 0
	for _, r := range f.inFolder(folderID) {
		last = max(last, r.Position)
	}
	return last, nil
}

func (f *FakeStore) Create(_ context.Context, imp *models.Import) (*models.Import, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r := imp.Record()
	r.CreatedAt, r.UpdatedAt = time.Now(), time.Now()
	f.imports[r.ID] = r
	return models.Restore(r), nil
}

func (f *FakeStore) Save(_ context.Context, imp *models.Import) (*models.Import, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	next := imp.Record()
	r, ok := f.imports[next.ID]
	if !ok {
		return nil, nil
	}
	r.ImportPath, r.ImportEnv, r.Position, r.UpdatedAt = next.ImportPath, next.ImportEnv, next.Position, time.Now()
	f.imports[r.ID] = r
	return models.Restore(r), nil
}

func (f *FakeStore) Delete(_ context.Context, folderID, id uuid.UUID) (*models.Import, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r, ok := f.imports[id]
	if !ok || r.FolderID != folderID {
		return nil, nil
	}
	delete(f.imports, id)
	return models.Restore(r), nil
}

func (f *FakeStore) Shift(_ context.Context, folderID uuid.UUID, position, target, step int) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	for id, r := range f.imports {
		if r.FolderID != folderID {
			continue
		}
		switch {
		case target == -1 && r.Position > position:
			r.Position -= step
		case target > position && r.Position > position && r.Position <= target && target != -1:
			r.Position -= step
		case target != -1 && target < position && r.Position >= target && r.Position < position:
			r.Position += step
		}
		f.imports[id] = r
	}
	return nil
}

func (f *FakeStore) SetPositions(_ context.Context, positions map[uuid.UUID]int) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	for id, pos := range positions {
		if r, ok := f.imports[id]; ok {
			r.Position = pos
			f.imports[id] = r
		}
	}
	return nil
}
