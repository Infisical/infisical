package additionalprivilegetest

import (
	"context"
	"sync"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/additionalprivilege/models"
)

type projectKey struct {
	org  uuid.UUID
	slug string
}

type FakeStore struct {
	mu       sync.RWMutex
	projects map[projectKey]*models.Project
}

func NewFakeStore() *FakeStore { return &FakeStore{projects: make(map[projectKey]*models.Project)} }

func (f *FakeStore) SeedProject(org uuid.UUID, slug string, p *models.Project) {
	f.mu.Lock()
	defer f.mu.Unlock()
	copy := *p
	f.projects[projectKey{org, slug}] = &copy
}

func (f *FakeStore) FindProjectBySlug(_ context.Context, org uuid.UUID, slug string) (*models.Project, error) {
	f.mu.RLock()
	defer f.mu.RUnlock()
	p := f.projects[projectKey{org, slug}]
	if p == nil {
		return nil, nil
	}
	copy := *p
	return &copy, nil
}
