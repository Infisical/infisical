// Package instancetest holds the in-memory store and the store contract for Secret Scanning projects.
package instancetest

import (
	"context"
	"slices"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretscanning/instance/models"
)

// FakeStore keeps projects and admin memberships in memory. Admins seeds the org admins ListOrgAdmins returns.
type FakeStore struct {
	mu       sync.Mutex
	projects []models.Project
	Admins   map[string][]models.AdminActor
	// ProjectAdmins records AddProjectAdmins by project ID.
	ProjectAdmins map[string][]models.AdminActor
	clock         time.Time
}

func NewFakeStore() *FakeStore {
	return &FakeStore{Admins: map[string][]models.AdminActor{}, ProjectAdmins: map[string][]models.AdminActor{}, clock: time.Now()}
}

// Snapshot is the restore hook pgtx.NewInMemoryRunner uses to roll back failed work.
func (f *FakeStore) Snapshot() func() {
	f.mu.Lock()
	defer f.mu.Unlock()
	projects := slices.Clone(f.projects)
	admins := map[string][]models.AdminActor{}
	for k, v := range f.ProjectAdmins {
		admins[k] = slices.Clone(v)
	}
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.projects, f.ProjectAdmins = projects, admins
	}
}

// AddProject stores a project with the given creation time, for tests that need several.
func (f *FakeStore) AddProject(orgID string, createdAt time.Time) models.Project {
	f.mu.Lock()
	defer f.mu.Unlock()
	p := models.Project{ID: uuid.NewString(), OrgID: orgID, Name: models.ProjectName, Slug: models.NewProjectSlug(), CreatedAt: createdAt}
	f.projects = append(f.projects, p)
	return p
}

func (f *FakeStore) ListProjects(_ context.Context, orgID string) ([]models.Project, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []models.Project
	for _, p := range f.projects {
		if p.OrgID == orgID {
			out = append(out, p)
		}
	}
	slices.SortStableFunc(out, func(a, b models.Project) int { return b.CreatedAt.Compare(a.CreatedAt) })
	return out, nil
}

func (f *FakeStore) FindActiveProjectID(ctx context.Context, orgID string) (*string, error) {
	projects, _ := f.ListProjects(ctx, orgID)
	if len(projects) == 0 {
		return nil, nil
	}
	return &projects[0].ID, nil
}

func (f *FakeStore) FindProject(_ context.Context, projectID string) (*models.Project, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, p := range f.projects {
		if p.ID == projectID {
			return &p, nil
		}
	}
	return nil, nil
}

func (f *FakeStore) LockProjectCreation(context.Context, string) error { return nil }

func (f *FakeStore) CreateProject(_ context.Context, orgID, slug string) (*models.Project, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.clock = f.clock.Add(time.Millisecond)
	p := models.Project{ID: uuid.NewString(), OrgID: orgID, Name: models.ProjectName, Slug: slug, CreatedAt: f.clock}
	f.projects = append(f.projects, p)
	return &p, nil
}

func (f *FakeStore) ListOrgAdmins(_ context.Context, orgID string) ([]models.AdminActor, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Clone(f.Admins[orgID]), nil
}

func (f *FakeStore) AddProjectAdmins(_ context.Context, _ string, projectID string, admins []models.AdminActor) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.ProjectAdmins[projectID] = append(f.ProjectAdmins[projectID], admins...)
	return nil
}
