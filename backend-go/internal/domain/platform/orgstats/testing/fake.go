// Package orgstatstest holds the in-memory stats store and the contract both stores meet.
package orgstatstest

import (
	"context"
	"sync"

	"github.com/infisical/api/internal/domain/platform/orgstats/models"
)

// FakeProject is a project as the counts see one.
type FakeProject struct {
	OrgID           string
	Type            models.ProjectType
	PendingDeletion bool
	Environments    int
}

// FakeStore counts the projects it was given. Findings are set per organization.
type FakeStore struct {
	mu       sync.Mutex
	projects []FakeProject
	Findings map[string]int
	// FindingsReads counts ScanningFindings calls, so a test can tell a cached read from a count.
	FindingsReads int
	Err           error
}

func NewFakeStore() *FakeStore { return &FakeStore{Findings: map[string]int{}} }

func (f *FakeStore) AddProject(project FakeProject) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.projects = append(f.projects, project)
}

func (f *FakeStore) Stats(_ context.Context, orgID string) (*models.Stats, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.Err != nil {
		return nil, f.Err
	}
	stats := &models.Stats{ProjectsByType: map[models.ProjectType]int{}}
	for _, project := range f.projects {
		if project.OrgID != orgID || project.PendingDeletion {
			continue
		}
		stats.ProjectsByType[project.Type]++
		if project.Type == models.ProjectTypeSecretManager {
			stats.Environments += project.Environments
		}
	}
	return stats, nil
}

func (f *FakeStore) ScanningFindings(_ context.Context, orgID string) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.FindingsReads++
	return f.Findings[orgID], f.Err
}
