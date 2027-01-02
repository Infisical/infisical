// Package hooktest holds the in-memory hook store and the contract every Store implementation must pass.
package hooktest

import (
	"context"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	avmodels "github.com/infisical/api/internal/domain/agentvault/agentvault/models"
	"github.com/infisical/api/internal/domain/agentvault/hook/models"
	"github.com/infisical/api/internal/domain/agentvault/hook/store"
)

// FakeService is a service row as far as hooks are concerned.
type FakeService struct {
	Ref       models.ServiceRef
	ProjectID string
	HookID    *uuid.UUID
	Inline    bool
	BundleIDs []string
}

// FakeStore is an in-memory Store.
type FakeStore struct {
	mu       sync.Mutex
	hooks    map[uuid.UUID]models.HookRecord
	services []FakeService
	now      time.Time
}

var _ store.Store = (*FakeStore)(nil)

func NewFakeStore() *FakeStore {
	return &FakeStore{hooks: map[uuid.UUID]models.HookRecord{}, now: time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)}
}

// Project returns a fresh project id.
func (f *FakeStore) Project(_ TB) string { return uuid.NewString() }

// Bundle returns a fresh bundle id.
func (f *FakeStore) Bundle(_ TB, _ string) string { return uuid.NewString() }

// Service adds a service.
func (f *FakeStore) Service(_ TB, seed ServiceSeed) uuid.UUID {
	f.mu.Lock()
	defer f.mu.Unlock()
	host := "api.example.com"
	service := FakeService{
		Ref:       models.ServiceRef{ID: uuid.New(), Name: seed.Name, Type: "http", HostPattern: &host},
		ProjectID: seed.ProjectID, HookID: seed.HookID, Inline: seed.Inline,
	}
	if seed.BundleID != "" {
		service.BundleIDs = []string{seed.BundleID}
	}
	f.services = append(f.services, service)
	return service.Ref.ID
}

// ServiceHook returns the hook a service uses.
func (f *FakeStore) ServiceHook(id uuid.UUID) *uuid.UUID {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, s := range f.services {
		if s.Ref.ID == id {
			return s.HookID
		}
	}
	return nil
}

// Count is the number of hooks stored.
func (f *FakeStore) Count() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.hooks)
}

// Snapshot returns a function that restores the current state, for pgtx.NewInMemoryRunner.
func (f *FakeStore) Snapshot() func() {
	f.mu.Lock()
	defer f.mu.Unlock()
	hooks := make(map[uuid.UUID]models.HookRecord, len(f.hooks))
	for k, v := range f.hooks {
		hooks[k] = v
	}
	services := make([]FakeService, len(f.services))
	copy(services, f.services)
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.hooks, f.services = hooks, services
	}
}

func record(h *models.Hook) models.HookRecord {
	return models.HookRecord{
		ID: h.ID(), ProjectID: h.ProjectID(), Name: h.Name(), Description: h.Description(), URL: h.URL(),
		EncryptedSecret: h.EncryptedSecret(), CreatedAt: h.CreatedAt(), UpdatedAt: h.UpdatedAt(),
	}
}

func (f *FakeStore) List(_ context.Context, filter store.ListFilter) ([]*models.Hook, int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	term := strings.ToLower(filter.Search)
	var matched []models.HookRecord
	for _, h := range f.hooks {
		if h.ProjectID != filter.ProjectID {
			continue
		}
		if term != "" && !strings.Contains(strings.ToLower(h.Name), term) && !strings.Contains(strings.ToLower(h.URL), term) {
			continue
		}
		matched = append(matched, h)
	}
	sort.Slice(matched, func(i, j int) bool { return matched[i].Name < matched[j].Name })
	total := len(matched)
	start := min(filter.Offset, total)
	end := min(start+filter.Limit, total)
	hooks := make([]*models.Hook, 0, end-start)
	for _, h := range matched[start:end] {
		hooks = append(hooks, models.RestoreHook(h))
	}
	return hooks, total, nil
}

func (f *FakeStore) find(projectID string, id uuid.UUID) *models.Hook {
	f.mu.Lock()
	defer f.mu.Unlock()
	h, ok := f.hooks[id]
	if !ok || h.ProjectID != projectID {
		return nil
	}
	return models.RestoreHook(h)
}

func (f *FakeStore) FindByID(_ context.Context, projectID string, id uuid.UUID) (*models.Hook, error) {
	return f.find(projectID, id), nil
}

func (f *FakeStore) LockByID(_ context.Context, projectID string, id uuid.UUID) (*models.Hook, error) {
	return f.find(projectID, id), nil
}

func (f *FakeStore) FindByName(_ context.Context, projectID, name string, excludeID *uuid.UUID) (*models.Hook, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.byName(projectID, name, excludeID), nil
}

func (f *FakeStore) byName(projectID, name string, excludeID *uuid.UUID) *models.Hook {
	for _, h := range f.hooks {
		if h.ProjectID == projectID && strings.EqualFold(h.Name, name) && (excludeID == nil || h.ID != *excludeID) {
			return models.RestoreHook(h)
		}
	}
	return nil
}

func (f *FakeStore) Create(_ context.Context, h *models.Hook) (*models.Hook, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.byName(h.ProjectID(), h.Name(), nil) != nil {
		return nil, store.ErrNameTaken
	}
	r := record(h)
	f.now = f.now.Add(time.Second)
	r.ID, r.CreatedAt, r.UpdatedAt = uuid.New(), f.now, f.now
	f.hooks[r.ID] = r
	return models.RestoreHook(r), nil
}

func (f *FakeStore) Update(_ context.Context, h *models.Hook) (*models.Hook, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	current, ok := f.hooks[h.ID()]
	if !ok {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	id := h.ID()
	if f.byName(current.ProjectID, h.Name(), &id) != nil {
		return nil, store.ErrNameTaken
	}
	r := record(h)
	f.now = f.now.Add(time.Second)
	r.ProjectID, r.CreatedAt, r.UpdatedAt = current.ProjectID, current.CreatedAt, f.now
	f.hooks[r.ID] = r
	return models.RestoreHook(r), nil
}

func (f *FakeStore) Delete(_ context.Context, id uuid.UUID) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.hooks, id)
	for i := range f.services {
		if f.services[i].HookID != nil && *f.services[i].HookID == id {
			f.services[i].HookID = nil
		}
	}
	return nil
}

func contains(ids []string, id string) bool {
	for _, candidate := range ids {
		if candidate == id {
			return true
		}
	}
	return false
}

func reaches(reach avmodels.Reach, s FakeService) bool {
	if reach.AccessBundles.All {
		return true
	}
	for _, bundle := range s.BundleIDs {
		if contains(reach.AccessBundles.IDs, bundle) {
			return true
		}
	}
	return contains(reach.GrantedServices.IDs, s.Ref.ID.String())
}

func (f *FakeStore) FindUsedBy(_ context.Context, hookIDs []uuid.UUID, reach avmodels.Reach) (map[uuid.UUID][]models.ServiceRef, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	usedBy := map[uuid.UUID][]models.ServiceRef{}
	if len(hookIDs) == 0 || store.ReachesNothing(reach) {
		return usedBy, nil
	}
	wanted := map[uuid.UUID]bool{}
	for _, id := range hookIDs {
		wanted[id] = true
	}
	for _, s := range f.sortedServices(func(a, b FakeService) bool { return a.Ref.Name < b.Ref.Name }) {
		if s.Inline || s.HookID == nil || !wanted[*s.HookID] || !reaches(reach, s) {
			continue
		}
		usedBy[*s.HookID] = append(usedBy[*s.HookID], s.Ref)
	}
	return usedBy, nil
}

func (f *FakeStore) sortedServices(less func(a, b FakeService) bool) []FakeService {
	sorted := make([]FakeService, len(f.services))
	copy(sorted, f.services)
	sort.SliceStable(sorted, func(i, j int) bool { return less(sorted[i], sorted[j]) })
	return sorted
}

func (f *FakeStore) LockServiceNames(context.Context, string) error { return nil }

func (f *FakeStore) LockServicesUsing(_ context.Context, projectID string, hookID uuid.UUID) ([]models.ServiceRef, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	refs := []models.ServiceRef{}
	for _, s := range f.sortedServices(func(a, b FakeService) bool { return a.Ref.ID.String() < b.Ref.ID.String() }) {
		if s.ProjectID == projectID && !s.Inline && s.HookID != nil && *s.HookID == hookID {
			refs = append(refs, s.Ref)
		}
	}
	return refs, nil
}

func (f *FakeStore) DetachFromServices(_ context.Context, serviceIDs []uuid.UUID) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	for i := range f.services {
		for _, id := range serviceIDs {
			if f.services[i].Ref.ID == id {
				f.services[i].HookID = nil
			}
		}
	}
	return nil
}
