// Package proxytest holds an in-memory proxy store and the contract every store must meet.
package proxytest

import (
	"context"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/agentvault/proxy/models"
	"github.com/infisical/api/internal/domain/agentvault/proxy/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// FakeStore is an in-memory store.Store. ProjectOrgs maps a project to its organization, which the Postgres
// store reads from projects.
type FakeStore struct {
	mu          sync.Mutex
	rows        map[uuid.UUID]models.Record
	ProjectOrgs map[string]string
}

func NewFakeStore() *FakeStore {
	return &FakeStore{rows: map[uuid.UUID]models.Record{}, ProjectOrgs: map[string]string{}}
}

// Snapshot copies the rows and returns a func that puts them back, for pgtx.NewInMemoryRunner.
func (f *FakeStore) Snapshot() (restore func()) {
	f.mu.Lock()
	defer f.mu.Unlock()
	saved := make(map[uuid.UUID]models.Record, len(f.rows))
	for k, v := range f.rows {
		saved[k] = v
	}
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.rows = saved
	}
}

// Len counts stored proxies, for tests asserting a refused write left nothing behind.
func (f *FakeStore) Len() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.rows)
}

func (f *FakeStore) nameTaken(rec models.Record) bool {
	for _, r := range f.rows {
		if r.ID != rec.ID && r.ProjectID == rec.ProjectID && r.Type == rec.Type && r.Name == rec.Name {
			return true
		}
	}
	return false
}

func (f *FakeStore) Create(_ context.Context, proxy *models.Proxy) (*models.Proxy, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec := proxy.Record()
	if f.nameTaken(rec) {
		return nil, store.ErrNameTaken
	}
	now := time.Now()
	rec.CreatedAt, rec.UpdatedAt, rec.OrgID = now, now, f.ProjectOrgs[rec.ProjectID]
	f.rows[rec.ID] = rec
	return models.RestoreProxy(rec), nil
}

func (f *FakeStore) FindInProject(_ context.Context, id uuid.UUID, projectID string, _ pgtx.ReadFrom) (*models.Proxy, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.rows[id]
	if !ok || rec.ProjectID != projectID || rec.Type != models.TypeProxy {
		return nil, nil //nolint:nilnil // absent row, see store.Store
	}
	return models.RestoreProxy(rec), nil
}

func (f *FakeStore) FindByName(_ context.Context, projectID, name string) (*models.Proxy, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, rec := range f.rows {
		if rec.ProjectID == projectID && rec.Type == models.TypeProxy && rec.Name == name {
			return models.RestoreProxy(rec), nil
		}
	}
	return nil, nil //nolint:nilnil // absent row, see store.Store
}

func (f *FakeStore) CountByProject(_ context.Context, projectID string) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, rec := range f.rows {
		if rec.ProjectID == projectID && rec.Type == models.TypeProxy {
			n++
		}
	}
	return n, nil
}

func (f *FakeStore) List(_ context.Context, filter store.ListFilter) ([]*models.Proxy, int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	term := strings.ToLower(filter.Search)
	var matched []models.Record
	for _, rec := range f.rows {
		if rec.ProjectID != filter.ProjectID || rec.Type != models.TypeProxy {
			continue
		}
		description := ""
		if rec.Description != nil {
			description = strings.ToLower(*rec.Description)
		}
		if term != "" && !strings.Contains(strings.ToLower(rec.Name), term) && !strings.Contains(description, term) {
			continue
		}
		matched = append(matched, rec)
	}
	sort.Slice(matched, func(i, j int) bool {
		a, b := matched[i], matched[j]
		if (a.Hosting == models.HostingManaged) != (b.Hosting == models.HostingManaged) {
			return a.Hosting == models.HostingManaged
		}
		var cmp int
		if filter.OrderBy == store.OrderByName {
			cmp = strings.Compare(a.Name, b.Name)
		} else {
			cmp = a.CreatedAt.Compare(b.CreatedAt)
		}
		if filter.Descending {
			cmp = -cmp
		}
		if cmp != 0 {
			return cmp < 0
		}
		return a.Name < b.Name
	})
	total := len(matched)
	start := min(filter.Offset, total)
	end := min(start+filter.Limit, total)
	out := make([]*models.Proxy, 0, end-start)
	for _, rec := range matched[start:end] {
		out = append(out, models.RestoreProxy(rec))
	}
	return out, total, nil
}

func (f *FakeStore) Save(_ context.Context, proxy *models.Proxy) (*models.Proxy, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec := proxy.Record()
	stored, ok := f.rows[rec.ID]
	if !ok {
		return nil, nil //nolint:nilnil // absent row, see store.Store
	}
	if f.nameTaken(rec) {
		return nil, store.ErrNameTaken
	}
	rec.CreatedAt, rec.OrgID, rec.UpdatedAt = stored.CreatedAt, stored.OrgID, time.Now()
	f.rows[rec.ID] = rec
	return models.RestoreProxy(rec), nil
}

func (f *FakeStore) Delete(_ context.Context, id uuid.UUID) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.rows, id)
	return nil
}

func (f *FakeStore) LockProjectForCreate(context.Context, string) error { return nil }
