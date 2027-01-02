package discoverytest

import (
	"context"
	"encoding/json"
	"sort"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/discovery/models"
)

// deleteDiscovered removes an account and, like the foreign key's cascade, the dependencies staged on it.
func (f *FakeStore) deleteDiscovered(id uuid.UUID) {
	delete(f.discovered, id)
	delete(f.sourceOf, id)
	kept := f.dependencies[:0]
	for _, d := range f.dependencies {
		if d.DiscoveredAccountID == nil || *d.DiscoveredAccountID != id {
			kept = append(kept, d)
		}
	}
	f.dependencies = kept
}

func (f *FakeStore) ScheduledSources(_ context.Context) ([]*models.Source, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []*models.Source
	for _, rec := range f.sources {
		if rec.Schedule == models.ScheduleDaily || rec.Schedule == models.ScheduleWeekly {
			out = append(out, models.RestoreSource(rec))
		}
	}
	return out, nil
}

func (f *FakeStore) CreateRun(_ context.Context, sourceID uuid.UUID, trigger models.RunTrigger, startedAt time.Time) (models.Run, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	now := f.tick()
	started := startedAt
	run := models.Run{ID: uuid.New(), DiscoverySourceID: sourceID, Status: models.RunRunning, TriggeredBy: trigger, StartedAt: &started, CreatedAt: now, UpdatedAt: now}
	f.runs = append(f.runs, run)
	return run, nil
}

func (f *FakeStore) updateRun(runID uuid.UUID, change func(*models.Run)) {
	for i := range f.runs {
		if f.runs[i].ID == runID {
			change(&f.runs[i])
			f.runs[i].UpdatedAt = f.tick()
		}
	}
}

func (f *FakeStore) CompleteRun(_ context.Context, runID uuid.UUID, c models.RunCompletion) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	var machineErrors json.RawMessage
	if len(c.MachineErrors) > 0 {
		encoded, err := json.Marshal(c.MachineErrors)
		if err != nil {
			return err
		}
		machineErrors = encoded
	}
	f.updateRun(runID, func(r *models.Run) {
		completed := c.CompletedAt
		r.Status, r.DiscoveredCount, r.NewCount = models.RunCompleted, c.DiscoveredCount, c.NewCount
		r.DependencyCount, r.NewDependencyCount = c.DependencyCount, c.NewDependencyCount
		r.SkippedAccountCount, r.SkippedDependencyCount = c.SkippedAccountCount, c.SkippedDependencyCount
		r.MachineErrors, r.CompletedAt = machineErrors, &completed
	})
	return nil
}

func (f *FakeStore) FailRun(_ context.Context, runID uuid.UUID, message string, completedAt time.Time) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.updateRun(runID, func(r *models.Run) {
		msg, completed := message, completedAt
		r.Status, r.ErrorMessage, r.CompletedAt = models.RunFailed, &msg, &completed
	})
	return nil
}

func (f *FakeStore) SetLastRunAt(_ context.Context, sourceID uuid.UUID, at time.Time) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.sources[sourceID]
	if !ok {
		return nil
	}
	rec.LastRunAt = &at
	f.sources[sourceID] = rec
	return nil
}

func (f *FakeStore) FingerprintLinks(_ context.Context, sourceID uuid.UUID) ([]models.FingerprintLink, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var links []models.FingerprintLink
	for id, d := range f.discovered {
		if f.sourceOf[id] == sourceID {
			links = append(links, models.FingerprintLink{ID: id, Fingerprint: d.Fingerprint, ImportedAccountID: d.importedAccountID, AccountType: d.AccountType})
		}
	}
	sort.Slice(links, func(i, j int) bool { return links[i].Fingerprint < links[j].Fingerprint })
	return links, nil
}

func (f *FakeStore) UpsertDiscovered(_ context.Context, sourceID uuid.UUID, a models.SealedAccount, seenAt time.Time) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	seen := seenAt
	for id, d := range f.discovered {
		if f.sourceOf[id] != sourceID || d.Fingerprint != a.Fingerprint {
			continue
		}
		if d.importedAccountID == nil {
			d.AccountType, d.Name, d.encryptedDetails = a.AccountType, a.Name, a.EncryptedDetails
		}
		d.stale, d.lastDiscoveredAt = false, &seen
		f.discovered[id] = d
		return false, nil
	}
	id := uuid.New()
	f.discovered[id] = discovered{
		StagedAccount:    models.StagedAccount{ID: id, AccountType: a.AccountType, Name: a.Name, Fingerprint: a.Fingerprint, CreatedAt: f.tick()},
		encryptedDetails: a.EncryptedDetails, lastDiscoveredAt: &seen,
	}
	f.sourceOf[id] = sourceID
	return true, nil
}

func (f *FakeStore) MarkStale(_ context.Context, ids []uuid.UUID) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, id := range ids {
		if d, ok := f.discovered[id]; ok {
			d.stale = true
			f.discovered[id] = d
		}
	}
	return nil
}

func (f *FakeStore) DeleteDiscovered(_ context.Context, ids []uuid.UUID) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, id := range ids {
		f.deleteDiscovered(id)
	}
	return nil
}

func (f *FakeStore) StoredDependencies(_ context.Context, projectID string, fingerprints []string) ([]models.StoredDependency, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	wanted := map[string]bool{}
	for _, fp := range fingerprints {
		wanted[fp] = true
	}
	var out []models.StoredDependency
	for _, d := range f.dependencies {
		if d.projectID == projectID && wanted[d.Fingerprint] {
			out = append(out, d.StoredDependency)
		}
	}
	return out, nil
}

func (f *FakeStore) UpsertDependency(_ context.Context, u models.DependencyUpsert) (uuid.UUID, bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	data, err := json.Marshal(u.Dependency.Data)
	if err != nil {
		return uuid.Nil, false, err
	}
	for i, d := range f.dependencies {
		sd := d.StoredDependency
		if d.projectID != u.ProjectID || sd.Fingerprint != u.Dependency.Fingerprint || sd.Machine != u.Dependency.Machine ||
			sd.Type != u.Dependency.Type || sd.Name != u.Dependency.Name {
			continue
		}
		f.dependencies[i].data = data
		if sd.AccountID == nil {
			f.dependencies[i].AccountID = u.AccountID
			f.dependencies[i].DiscoveredAccountID = u.DiscoveredAccountID
		} else {
			f.dependencies[i].DiscoveredAccountID = nil
		}
		return sd.ID, false, nil
	}
	dep := dependency{
		StoredDependency: models.StoredDependency{
			ID: uuid.New(), Fingerprint: u.Dependency.Fingerprint, Machine: u.Dependency.Machine, Type: u.Dependency.Type,
			Name: u.Dependency.Name, AccountID: u.AccountID, DiscoveredAccountID: u.DiscoveredAccountID,
		},
		projectID: u.ProjectID, data: data,
	}
	f.dependencies = append(f.dependencies, dep)
	return dep.ID, true, nil
}

func (f *FakeStore) DeleteStaleDependencies(_ context.Context, scope models.DependencyPruneScope) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if scope.IsEmpty() {
		return nil
	}
	in := func(ids []uuid.UUID, id *uuid.UUID) bool {
		if id == nil {
			return false
		}
		for _, candidate := range ids {
			if candidate == *id {
				return true
			}
		}
		return false
	}
	machines := map[string]bool{}
	for _, m := range scope.ScannedMachines {
		machines[m] = true
	}
	kept := f.dependencies[:0]
	for _, d := range f.dependencies {
		owned := in(scope.AccountIDs, d.AccountID) || in(scope.DiscoveredAccountIDs, d.DiscoveredAccountID)
		id := d.ID
		if d.projectID == scope.ProjectID && machines[d.Machine] && owned && !in(scope.KeepIDs, &id) {
			continue
		}
		kept = append(kept, d)
	}
	f.dependencies = kept
	return nil
}

func (f *FakeStore) AccountDependencies(_ context.Context, accountID uuid.UUID) ([]models.AccountDependency, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []models.AccountDependency
	for _, d := range f.dependencies {
		if d.AccountID != nil && *d.AccountID == accountID {
			out = append(out, models.AccountDependency{ID: d.ID, Type: d.Type, Name: d.Name, Machine: d.Machine, Data: d.data})
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Machine != out[j].Machine {
			return out[i].Machine < out[j].Machine
		}
		return out[i].Name < out[j].Name
	})
	return out, nil
}

// Source returns the stored state of a source, for tests asserting what a scan changed.
func (f *FakeStore) Source(id uuid.UUID) *models.Source {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.sources[id]
	if !ok {
		return nil
	}
	return models.RestoreSource(rec)
}

// SetSchedule changes a source's schedule and last run, for tests of scheduled scans.
func (f *FakeStore) SetSchedule(id uuid.UUID, schedule models.Schedule, lastRunAt *time.Time) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec := f.sources[id]
	rec.Schedule, rec.LastRunAt = schedule, lastRunAt
	f.sources[id] = rec
}

// Runs returns every run of the source, newest first.
func (f *FakeStore) Runs(sourceID uuid.UUID) []models.Run {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.newestFirst(sourceID)
}
