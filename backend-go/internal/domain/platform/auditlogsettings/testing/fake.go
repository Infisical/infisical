// Package auditlogsettingstest holds the in-memory settings store and the contract both stores pass.
package auditlogsettingstest

import (
	"context"
	"maps"
	"sync"

	"github.com/infisical/api/internal/domain/platform/auditlogsettings/models"
	"github.com/infisical/api/internal/domain/platform/auditlogsettings/store"
	auditlog "github.com/infisical/api/internal/platform/audit"
)

type FakeStore struct {
	mu        sync.Mutex
	overrides map[models.Scope]map[auditlog.EventClass]bool
	orgs      map[string]store.Organization
	projects  map[string]store.Project
}

func NewFakeStore() *FakeStore {
	return &FakeStore{
		overrides: map[models.Scope]map[auditlog.EventClass]bool{},
		orgs:      map[string]store.Organization{},
		projects:  map[string]store.Project{},
	}
}

func (f *FakeStore) AddOrganization(orgID string, org store.Organization) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.orgs[orgID] = org
}

func (f *FakeStore) AddProject(projectID string, project store.Project) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.projects[projectID] = project
}

// Snapshot captures the state for pgtx.NewInMemoryRunner to restore when the work fails.
func (f *FakeStore) Snapshot() func() {
	f.mu.Lock()
	defer f.mu.Unlock()
	overrides := make(map[models.Scope]map[auditlog.EventClass]bool, len(f.overrides))
	for scope, saved := range f.overrides {
		overrides[scope] = maps.Clone(saved)
	}
	projects := maps.Clone(f.projects)
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.overrides, f.projects = overrides, projects
	}
}

func (f *FakeStore) FindOverrides(_ context.Context, scope models.Scope) (models.Overrides, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return models.RestoreOverrides(f.overrides[scope]), nil
}

func (f *FakeStore) ReplaceOverrides(_ context.Context, scope models.Scope, overrides models.Overrides) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	saved := map[auditlog.EventClass]bool{}
	for _, setting := range overrides.Configurable() {
		saved[setting.EventClass] = setting.IsEnabled
	}
	f.overrides[scope] = saved
	return nil
}

func (*FakeStore) LockScope(context.Context, models.Scope) error { return nil }

func (f *FakeStore) FindOrganization(_ context.Context, orgID string) (*store.Organization, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	org, ok := f.orgs[orgID]
	if !ok {
		return nil, nil
	}
	return &org, nil
}

func (f *FakeStore) FindProject(_ context.Context, projectID string) (*store.Project, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	project, ok := f.projects[projectID]
	if !ok {
		return nil, nil
	}
	return &project, nil
}

func (f *FakeStore) SetProjectRetention(_ context.Context, projectID string, days *int) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if project, ok := f.projects[projectID]; ok {
		project.AuditLogsRetentionDays = days
		f.projects[projectID] = project
	}
	return nil
}
