// Package proxiedservicetest provides the in-memory Store and the contract every Store must pass.
package proxiedservicetest

import (
	"context"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/infisical/api/internal/domain/secretsmanager/proxiedservice/models"
	"github.com/infisical/api/internal/domain/secretsmanager/proxiedservice/store"
)

// FakeStore is an in-memory store.Store for service tests.
type FakeStore struct {
	mu          sync.Mutex
	services    []models.ServiceRecord
	credentials []models.Credential
	seq         int
	// environments names the environment of a folder, which Postgres reads through joins.
	environments map[string][2]string
}

var _ store.Store = (*FakeStore)(nil)

func NewFakeStore() *FakeStore { return &FakeStore{} }

// tick returns strictly increasing times so updates are visible without sleeping.
func (f *FakeStore) tick() time.Time {
	f.seq++
	return time.Unix(0, 0).Add(time.Duration(f.seq) * time.Millisecond)
}

// Seed stores a service with its credentials, as the retired create route once did. The record
// names the folder's project and environment, which Postgres reads through joins.
func (f *FakeStore) Seed(rec models.ServiceRecord, credentials []models.Credential) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec.CreatedAt = f.tick()
	rec.UpdatedAt = rec.CreatedAt
	f.services = append(f.services, rec)
	f.insertCredentials(rec.ID, credentials)
}

func (f *FakeStore) insertCredentials(serviceID string, credentials []models.Credential) []models.Credential {
	stored := make([]models.Credential, 0, len(credentials))
	for _, c := range credentials {
		f.seq++
		c.ID = "credential-" + strconv.Itoa(f.seq)
		c.ServiceID = serviceID
		c.SubstitutionSurfaces = slices.Clone(c.SubstitutionSurfaces)
		stored = append(stored, c)
	}
	f.credentials = append(f.credentials, stored...)
	return slices.Clone(stored)
}

// Snapshot returns everything stored, for asserting that a rejected call changed nothing.
func (f *FakeStore) Snapshot() ([]models.ServiceRecord, []models.Credential) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Clone(f.services), slices.Clone(f.credentials)
}

// Restore puts back a Snapshot; pgtx.NewInMemoryRunner uses the pair to undo failed work.
func (f *FakeStore) Restore(services []models.ServiceRecord, credentials []models.Credential) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.services, f.credentials = services, credentials
}

func (f *FakeStore) index(id string) int {
	return slices.IndexFunc(f.services, func(r models.ServiceRecord) bool { return r.ID == id })
}

func (f *FakeStore) FindByID(_ context.Context, id string) (*models.Service, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	i := f.index(id)
	if i == -1 {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	return models.RestoreService(f.services[i]), nil
}

func (f *FakeStore) FindByName(_ context.Context, folderID, name string) (*models.Service, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, rec := range f.services {
		if rec.FolderID == folderID && rec.Name == name {
			return models.RestoreService(rec), nil
		}
	}
	return nil, nil //nolint:nilnil // absent row is not an error, see Store
}

func (f *FakeStore) ListByFolder(_ context.Context, folderID string) ([]*models.Service, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	services := []*models.Service{}
	for _, rec := range f.services {
		if rec.FolderID == folderID {
			services = append(services, models.RestoreService(rec))
		}
	}
	return services, nil
}

func (f *FakeStore) ListCredentials(_ context.Context, serviceIDs []string) ([]models.Credential, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	credentials := []models.Credential{}
	for _, c := range f.credentials {
		if slices.Contains(serviceIDs, c.ServiceID) {
			credentials = append(credentials, c)
		}
	}
	return credentials, nil
}

func (f *FakeStore) Save(_ context.Context, service *models.Service) (*models.Service, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec := service.Record()
	i := f.index(rec.ID)
	if i == -1 {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	stored := f.services[i]
	stored.Name, stored.HostPattern, stored.IsEnabled = rec.Name, rec.HostPattern, rec.IsEnabled
	stored.UpdatedAt = f.tick()
	f.services[i] = stored
	return models.RestoreService(stored), nil
}

func (f *FakeStore) ReplaceCredentials(_ context.Context, serviceID string, credentials []models.Credential) ([]models.Credential, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.credentials = slices.DeleteFunc(slices.Clone(f.credentials), func(c models.Credential) bool { return c.ServiceID == serviceID })
	return f.insertCredentials(serviceID, credentials), nil
}

func (f *FakeStore) Delete(_ context.Context, id string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.services = slices.DeleteFunc(slices.Clone(f.services), func(r models.ServiceRecord) bool { return r.ID == id })
	f.credentials = slices.DeleteFunc(slices.Clone(f.credentials), func(c models.Credential) bool { return c.ServiceID == id })
	return nil
}

func (f *FakeStore) StampLastUsed(_ context.Context, id string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if i := f.index(id); i != -1 {
		now := f.tick()
		f.services[i].LastUsedAt = &now
	}
	return nil
}

// PlaceFolder records the ID and name of the environment a folder is in.
func (f *FakeStore) PlaceFolder(folderID, environmentID, environmentName string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.environments == nil {
		f.environments = map[string][2]string{}
	}
	f.environments[folderID] = [2]string{environmentID, environmentName}
}

func (f *FakeStore) matching(folderIDs []string, search string) []models.ServiceRecord {
	var matched []models.ServiceRecord
	for _, rec := range f.services {
		if slices.Contains(folderIDs, rec.FolderID) && strings.Contains(strings.ToLower(rec.Name), strings.ToLower(search)) {
			matched = append(matched, rec)
		}
	}
	return matched
}

func (f *FakeStore) ListForDashboard(_ context.Context, filter store.DashboardFilter) ([]store.DashboardEntry, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	matched := f.matching(filter.FolderIDs, filter.Search)
	slices.SortStableFunc(matched, func(a, b models.ServiceRecord) int {
		if filter.Descending {
			return strings.Compare(b.Name, a.Name)
		}
		return strings.Compare(a.Name, b.Name)
	})
	entries := []store.DashboardEntry{}
	rank, previous := 0, ""
	for i, rec := range matched {
		if i == 0 || rec.Name != previous {
			rank++
			previous = rec.Name
		}
		if filter.Limit > 0 && (rank <= filter.Offset || rank > filter.Offset+filter.Limit) {
			continue
		}
		env := f.environments[rec.FolderID]
		entries = append(entries, store.DashboardEntry{Service: models.RestoreService(rec), EnvironmentID: env[0], EnvironmentName: env[1]})
	}
	return entries, nil
}

func (f *FakeStore) CountNames(_ context.Context, folderIDs []string, search string) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	names := map[string]bool{}
	for _, rec := range f.matching(folderIDs, search) {
		names[rec.Name] = true
	}
	return len(names), nil
}
