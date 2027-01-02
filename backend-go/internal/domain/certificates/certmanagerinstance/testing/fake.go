// Package certmanagerinstancetest provides the in-memory Store and the contract every Store must pass.
package certmanagerinstancetest

import (
	"context"
	"sync"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certmanagerinstance/models"
	"github.com/infisical/api/internal/domain/certificates/certmanagerinstance/store"
)

// FakeStore is an in-memory store.Store. Projects, organizations and the resources they hold belong to other
// domains, so tests add them with AddOrg, AddProject and SetCounts.
type FakeStore struct {
	mu       sync.Mutex
	orgs     map[uuid.UUID]*models.Org
	projects map[uuid.UUID][]models.Project
	counts   map[string]models.ResourceCounts
}

var _ store.Store = (*FakeStore)(nil)

func NewFakeStore() *FakeStore {
	return &FakeStore{
		orgs:     map[uuid.UUID]*models.Org{},
		projects: map[uuid.UUID][]models.Project{},
		counts:   map[string]models.ResourceCounts{},
	}
}

func (f *FakeStore) AddOrg(orgID uuid.UUID, defaultProjectID *string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.orgs[orgID] = &models.Org{DefaultProjectID: defaultProjectID}
}

func (f *FakeStore) AddProject(orgID uuid.UUID, project models.Project) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.projects[orgID] = append(f.projects[orgID], project)
}

func (f *FakeStore) SetCounts(projectID string, counts models.ResourceCounts) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.counts[projectID] = counts
}

func (f *FakeStore) ListProjects(_ context.Context, orgID uuid.UUID) ([]models.Project, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]models.Project(nil), f.projects[orgID]...), nil
}

func (f *FakeStore) IsCertManagerProject(_ context.Context, projectID string, orgID uuid.UUID) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, p := range f.projects[orgID] {
		if p.ID == projectID {
			return true, nil
		}
	}
	return false, nil
}

func (f *FakeStore) FindOrg(_ context.Context, orgID uuid.UUID) (*models.Org, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	org, ok := f.orgs[orgID]
	if !ok {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	copied := *org
	return &copied, nil
}

func (f *FakeStore) SetDefaultProject(_ context.Context, orgID uuid.UUID, projectID string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if org, ok := f.orgs[orgID]; ok {
		id := projectID
		org.DefaultProjectID = &id
	}
	return nil
}

func (f *FakeStore) CountResources(_ context.Context, projectIDs []string) (map[string]models.ResourceCounts, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	counts := map[string]models.ResourceCounts{}
	for _, id := range projectIDs {
		if c, ok := f.counts[id]; ok && c != (models.ResourceCounts{}) {
			counts[id] = c
		}
	}
	return counts, nil
}
