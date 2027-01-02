// Package discoverytest provides the in-memory Store and the contract every Store must pass.
package discoverytest

import (
	"context"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/discovery/models"
	"github.com/infisical/api/internal/domain/pam/discovery/store"
)

type discovered struct {
	models.StagedAccount
	importedAccountID *uuid.UUID
	accountName       string
	folderName        *string
	stale             bool
	lastDiscoveredAt  *time.Time
	encryptedDetails  []byte
}

type dependency struct {
	models.StoredDependency
	projectID string
	data      []byte
}

// FakeStore is an in-memory store.Store for service tests. Its Add* methods seed what scans write.
type FakeStore struct {
	mu           sync.Mutex
	sources      map[uuid.UUID]models.SourceRecord
	runs         []models.Run
	discovered   map[uuid.UUID]discovered
	sourceOf     map[uuid.UUID]uuid.UUID
	dependencies []dependency
	seq          int
}

var _ store.Store = (*FakeStore)(nil)

func NewFakeStore() *FakeStore {
	return &FakeStore{
		sources: map[uuid.UUID]models.SourceRecord{}, discovered: map[uuid.UUID]discovered{}, sourceOf: map[uuid.UUID]uuid.UUID{},
	}
}

func (f *FakeStore) tick() time.Time {
	f.seq++
	return time.Unix(0, 0).Add(time.Duration(f.seq) * time.Millisecond)
}

func (f *FakeStore) AddSource(projectID, name string, discoveryType models.Type) *models.Source {
	f.mu.Lock()
	defer f.mu.Unlock()
	now := f.tick()
	rec := models.SourceRecord{
		ID: uuid.New(), ProjectID: projectID, Name: name, DiscoveryType: discoveryType, CredentialAccountID: uuid.New(),
		DiscoveryConfiguration: []byte(`{}`), Schedule: models.ScheduleManual, CreatedAt: now, UpdatedAt: now,
	}
	f.sources[rec.ID] = rec
	return models.RestoreSource(rec)
}

func (f *FakeStore) AddRun(sourceID uuid.UUID, status models.RunStatus, errorMessage *string) models.Run {
	f.mu.Lock()
	defer f.mu.Unlock()
	now := f.tick()
	run := models.Run{
		ID: uuid.New(), DiscoverySourceID: sourceID, Status: status, TriggeredBy: models.TriggerManual,
		ErrorMessage: errorMessage, CreatedAt: now, UpdatedAt: now,
	}
	f.runs = append(f.runs, run)
	return run
}

func (f *FakeStore) AddStaged(sourceID uuid.UUID, name string) uuid.UUID {
	f.mu.Lock()
	defer f.mu.Unlock()
	id := uuid.New()
	f.discovered[id] = discovered{StagedAccount: models.StagedAccount{
		ID: id, AccountType: "windows-ad", Name: name, Fingerprint: "fp-" + name, CreatedAt: f.tick(),
	}}
	f.sourceOf[id] = sourceID
	return id
}

func (f *FakeStore) AddStale(sourceID uuid.UUID, accountName string, folderName *string) uuid.UUID {
	f.mu.Lock()
	defer f.mu.Unlock()
	id, accountID, seen := uuid.New(), uuid.New(), f.tick()
	f.discovered[id] = discovered{
		StagedAccount:     models.StagedAccount{ID: id, AccountType: "windows-ad", Name: "discovered-" + accountName, Fingerprint: "fp-" + accountName, CreatedAt: seen},
		importedAccountID: &accountID, accountName: accountName, folderName: folderName, stale: true, lastDiscoveredAt: &seen,
	}
	f.sourceOf[id] = sourceID
	return id
}

func (f *FakeStore) AddDependency(discoveredAccountID uuid.UUID, name string) models.Dependency {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.tick()
	owner := discoveredAccountID
	dep := dependency{
		StoredDependency: models.StoredDependency{
			ID: uuid.New(), Fingerprint: "dep-" + uuid.NewString(), Machine: "host-1", Type: "windows-service", Name: name,
			DiscoveredAccountID: &owner,
		},
		projectID: f.sources[f.sourceOf[discoveredAccountID]].ProjectID, data: []byte(`{}`),
	}
	f.dependencies = append(f.dependencies, dep)
	return models.Dependency{ID: dep.ID, DiscoveredAccountID: owner, Type: dep.Type, Name: name, Machine: dep.Machine}
}

func (f *FakeStore) FindSource(_ context.Context, id uuid.UUID) (*models.Source, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.sources[id]
	if !ok {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	return models.RestoreSource(rec), nil
}

func matches(name, search string) bool {
	return search == "" || strings.Contains(strings.ToLower(name), strings.ToLower(search))
}

func (f *FakeStore) ListSources(_ context.Context, projectID, search string) ([]*models.Source, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var recs []models.SourceRecord
	for _, rec := range f.sources {
		if rec.ProjectID == projectID && matches(rec.Name, search) {
			recs = append(recs, rec)
		}
	}
	sort.Slice(recs, func(i, j int) bool { return recs[i].Name < recs[j].Name })
	sources := make([]*models.Source, 0, len(recs))
	for _, rec := range recs {
		sources = append(sources, models.RestoreSource(rec))
	}
	return sources, nil
}

func (f *FakeStore) DeleteSource(_ context.Context, id uuid.UUID) (*models.Source, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.sources[id]
	if !ok {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	delete(f.sources, id)
	kept := f.runs[:0]
	for _, r := range f.runs {
		if r.DiscoverySourceID != id {
			kept = append(kept, r)
		}
	}
	f.runs = kept
	for accountID, sourceID := range f.sourceOf {
		if sourceID == id {
			f.deleteDiscovered(accountID)
		}
	}
	return models.RestoreSource(rec), nil
}

func (f *FakeStore) newestFirst(sourceID uuid.UUID) []models.Run {
	var runs []models.Run
	for _, r := range f.runs {
		if r.DiscoverySourceID == sourceID {
			runs = append(runs, r)
		}
	}
	sort.SliceStable(runs, func(i, j int) bool { return runs[i].CreatedAt.After(runs[j].CreatedAt) })
	return runs
}

func (f *FakeStore) LatestRuns(_ context.Context, sourceIDs []uuid.UUID) (map[uuid.UUID]models.Run, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	latest := map[uuid.UUID]models.Run{}
	for _, id := range sourceIDs {
		if runs := f.newestFirst(id); len(runs) > 0 {
			latest[id] = runs[0]
		}
	}
	return latest, nil
}

func window[T any](items []T, offset, limit int) []T {
	if offset >= len(items) {
		return []T{}
	}
	items = items[offset:]
	if limit > 0 && limit < len(items) {
		items = items[:limit]
	}
	return items
}

func (f *FakeStore) ListRuns(_ context.Context, sourceID uuid.UUID, offset, limit int) ([]models.Run, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return window(f.newestFirst(sourceID), offset, limit), nil
}

func (f *FakeStore) HasRunningRun(_ context.Context, sourceID uuid.UUID) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, r := range f.runs {
		if r.DiscoverySourceID == sourceID && r.Status == models.RunRunning {
			return true, nil
		}
	}
	return false, nil
}

func (f *FakeStore) ListStaged(_ context.Context, sourceID uuid.UUID, page models.Page) ([]models.StagedAccount, int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var staged []models.StagedAccount
	for id, d := range f.discovered {
		if f.sourceOf[id] == sourceID && d.importedAccountID == nil && !d.stale && matches(d.Name, page.Search) {
			staged = append(staged, d.StagedAccount)
		}
	}
	sort.Slice(staged, func(i, j int) bool { return staged[i].Name < staged[j].Name })
	return window(staged, page.Offset, page.Limit), len(staged), nil
}

func (f *FakeStore) ListStale(_ context.Context, sourceID uuid.UUID, page models.Page) ([]models.StaleAccount, int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var stale []models.StaleAccount
	for id, d := range f.discovered {
		if f.sourceOf[id] == sourceID && d.importedAccountID != nil && d.stale && matches(d.accountName, page.Search) {
			stale = append(stale, models.StaleAccount{
				ID: id, AccountID: *d.importedAccountID, AccountName: d.accountName, FolderName: d.folderName,
				AccountType: d.AccountType, LastDiscoveredAt: d.lastDiscoveredAt,
			})
		}
	}
	sort.Slice(stale, func(i, j int) bool { return stale[i].AccountName < stale[j].AccountName })
	return window(stale, page.Offset, page.Limit), len(stale), nil
}

func (f *FakeStore) DependenciesOf(_ context.Context, discoveredAccountIDs []uuid.UUID) ([]models.Dependency, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	wanted := map[uuid.UUID]bool{}
	for _, id := range discoveredAccountIDs {
		wanted[id] = true
	}
	var deps []models.Dependency
	for _, d := range f.dependencies {
		if d.DiscoveredAccountID != nil && wanted[*d.DiscoveredAccountID] {
			deps = append(deps, models.Dependency{ID: d.ID, DiscoveredAccountID: *d.DiscoveredAccountID, Type: d.Type, Name: d.Name, Machine: d.Machine})
		}
	}
	return deps, nil
}

func (f *FakeStore) nameTaken(rec models.SourceRecord) bool {
	for id, other := range f.sources {
		if id != rec.ID && other.ProjectID == rec.ProjectID && other.Name == rec.Name {
			return true
		}
	}
	return false
}

func (f *FakeStore) CreateSource(_ context.Context, src *models.Source) (*models.Source, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec := src.Record()
	if f.nameTaken(rec) {
		return nil, store.ErrDuplicateName
	}
	now := f.tick()
	rec.CreatedAt, rec.UpdatedAt = now, now
	f.sources[rec.ID] = rec
	return models.RestoreSource(rec), nil
}

func (f *FakeStore) UpdateSource(_ context.Context, src *models.Source) (*models.Source, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec := src.Record()
	stored, ok := f.sources[rec.ID]
	if !ok {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	if f.nameTaken(rec) {
		return nil, store.ErrDuplicateName
	}
	rec.ProjectID, rec.DiscoveryType, rec.LastRunAt, rec.CreatedAt = stored.ProjectID, stored.DiscoveryType, stored.LastRunAt, stored.CreatedAt
	rec.UpdatedAt = f.tick()
	f.sources[rec.ID] = rec
	return models.RestoreSource(rec), nil
}
