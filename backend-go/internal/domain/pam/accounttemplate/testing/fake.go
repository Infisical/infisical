// Package accounttemplatetest provides the in-memory Store and the contract every Store must pass.
package accounttemplatetest

import (
	"context"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/accounttemplate/models"
	"github.com/infisical/api/internal/domain/pam/accounttemplate/store"
)

// FakeStore is an in-memory store.Store for service tests. Accounts are not modeled; tests set what the
// account-side queries return with SetStats, SetOrgTreeCount and SetRecordingOverrideApps.
type FakeStore struct {
	mu           sync.Mutex
	templates    map[uuid.UUID]models.Record
	stats        map[uuid.UUID]models.Stats
	overrideApps map[uuid.UUID][]string
	orgTreeCount int
	Rescheduled  []Reschedule
	seq          int
}

// Reschedule records one schedule re-derivation the service asked for.
type Reschedule struct {
	TemplateID uuid.UUID
	Kind       string
	All        bool
}

var _ store.Store = (*FakeStore)(nil)

func NewFakeStore() *FakeStore {
	return &FakeStore{templates: map[uuid.UUID]models.Record{}, stats: map[uuid.UUID]models.Stats{}, overrideApps: map[uuid.UUID][]string{}}
}

func (f *FakeStore) SetStats(id uuid.UUID, st models.Stats) {
	f.mu.Lock()
	f.stats[id] = st
	f.mu.Unlock()
}
func (f *FakeStore) SetOrgTreeCount(n int) { f.mu.Lock(); f.orgTreeCount = n; f.mu.Unlock() }
func (f *FakeStore) SetRecordingOverrideApps(id uuid.UUID, apps []string) {
	f.mu.Lock()
	f.overrideApps[id] = apps
	f.mu.Unlock()
}

// Snapshot returns a function that restores the current state, for pgtx.NewInMemoryRunner.
func (f *FakeStore) Snapshot() func() {
	f.mu.Lock()
	defer f.mu.Unlock()
	saved := make(map[uuid.UUID]models.Record, len(f.templates))
	for k := range f.templates {
		saved[k] = f.templates[k]
	}
	rescheduled := append([]Reschedule(nil), f.Rescheduled...)
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.templates = saved
		f.Rescheduled = rescheduled
	}
}

func (f *FakeStore) tick() time.Time {
	f.seq++
	return time.Unix(0, 0).Add(time.Duration(f.seq) * time.Millisecond)
}

func (f *FakeStore) nameTaken(rec *models.Record) bool {
	for id := range f.templates {
		other := f.templates[id]
		if id != rec.ID && other.ProjectID == rec.ProjectID && other.Name == rec.Name {
			return true
		}
	}
	return false
}

func (f *FakeStore) Create(_ context.Context, t *models.Template) (*models.Template, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec := t.Record()
	if f.nameTaken(&rec) {
		return nil, store.ErrNameTaken
	}
	rec.CreatedAt = f.tick()
	rec.UpdatedAt = rec.CreatedAt
	f.templates[rec.ID] = rec
	return models.Restore(&rec), nil
}

func (f *FakeStore) FindByID(_ context.Context, id uuid.UUID) (*models.Template, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if rec, ok := f.templates[id]; ok {
		return models.Restore(&rec), nil
	}
	return nil, nil //nolint:nilnil // see store.Store
}

func (f *FakeStore) ListByProject(_ context.Context, projectID string, filter store.Filter) ([]store.ListItem, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	search := strings.ToLower(filter.Search)
	var items []store.ListItem
	for id := range f.templates {
		rec := f.templates[id]
		if rec.ProjectID != projectID || (filter.Type != "" && rec.Type != filter.Type) {
			continue
		}
		if search != "" && !strings.Contains(strings.ToLower(rec.Name), search) && !strings.Contains(string(rec.Type), search) {
			continue
		}
		items = append(items, store.ListItem{Template: models.Restore(&rec), AccountCount: f.stats[rec.ID].AccountCount})
	}
	sort.Slice(items, func(i, j int) bool { return items[i].Template.Name() < items[j].Template.Name() })
	return items, nil
}

func (f *FakeStore) Save(_ context.Context, t *models.Template) (*models.Template, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec := t.Record()
	old, ok := f.templates[rec.ID]
	if !ok {
		return nil, nil //nolint:nilnil // see store.Store
	}
	if f.nameTaken(&rec) {
		return nil, store.ErrNameTaken
	}
	rec.CreatedAt = old.CreatedAt
	rec.UpdatedAt = f.tick()
	f.templates[rec.ID] = rec
	return models.Restore(&rec), nil
}

func (f *FakeStore) Delete(_ context.Context, id uuid.UUID) (*models.Template, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.templates[id]
	if !ok {
		return nil, nil //nolint:nilnil // see store.Store
	}
	delete(f.templates, id)
	return models.Restore(&rec), nil
}

func (f *FakeStore) Stats(_ context.Context, id uuid.UUID) (models.Stats, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.stats[id], nil
}

func (f *FakeStore) CountInOrgTree(context.Context, uuid.UUID) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.orgTreeCount, nil
}

func (f *FakeStore) RecordingOverrideApps(_ context.Context, id uuid.UUID) ([]string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.overrideApps[id], nil
}

func (f *FakeStore) RescheduleRotations(_ context.Context, id uuid.UUID, all bool) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.Rescheduled = append(f.Rescheduled, Reschedule{TemplateID: id, Kind: "rotation", All: all})
	return nil
}

func (f *FakeStore) RescheduleHeartbeats(_ context.Context, id uuid.UUID, all bool) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.Rescheduled = append(f.Rescheduled, Reschedule{TemplateID: id, Kind: "heartbeat", All: all})
	return nil
}
