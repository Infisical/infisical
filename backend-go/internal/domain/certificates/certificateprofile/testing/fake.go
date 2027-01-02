// Package certificateprofiletest holds an in-memory certificate profile store and the contract every store meets.
package certificateprofiletest

import (
	"context"
	"sync"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certificateprofile/models"
	"github.com/infisical/api/internal/domain/certificates/certificateprofile/store"
)

type FakeStore struct {
	mu         sync.Mutex
	profiles   map[uuid.UUID]models.Record
	projectOrg map[string]uuid.UUID
	policies   map[uuid.UUID]models.PolicySummary
	extras     map[uuid.UUID]models.Details
}

func NewFakeStore() *FakeStore {
	return &FakeStore{
		profiles:   map[uuid.UUID]models.Record{},
		projectOrg: map[string]uuid.UUID{},
		policies:   map[uuid.UUID]models.PolicySummary{},
		extras:     map[uuid.UUID]models.Details{},
	}
}

var _ store.Store = (*FakeStore)(nil)

func (f *FakeStore) AddProject(projectID string, orgID uuid.UUID) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.projectOrg[projectID] = orgID
}

func (f *FakeStore) AddPolicy(p models.PolicySummary) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.policies[p.ID] = p
}

func (f *FakeStore) AddProfile(r models.Record) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.profiles[r.ID] = r
}

// SetConfigs sets the CA and enrollment configuration FindDetails returns for a profile.
func (f *FakeStore) SetConfigs(profileID uuid.UUID, d models.Details) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.extras[profileID] = d
}

func (f *FakeStore) FindByID(_ context.Context, id uuid.UUID) (*models.Profile, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r, ok := f.profiles[id]
	if !ok {
		return nil, nil
	}
	return models.RestoreProfile(r), nil
}

func (f *FakeStore) FindBySlug(_ context.Context, projectID, slug string) (*models.Profile, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, r := range f.profiles {
		if r.ProjectID == projectID && r.Slug == slug {
			return models.RestoreProfile(r), nil
		}
	}
	return nil, nil
}

func (f *FakeStore) FindDetails(_ context.Context, id uuid.UUID) (*models.Details, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r, ok := f.profiles[id]
	if !ok {
		return nil, nil
	}
	d := f.extras[id]
	d.Profile = models.RestoreProfile(r)
	d.OrgID = f.projectOrg[r.ProjectID]
	if p, ok := f.policies[r.PolicyID]; ok {
		d.Policy = &p
	}
	return &d, nil
}

func (f *FakeStore) Delete(_ context.Context, id uuid.UUID) (*models.Profile, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r, ok := f.profiles[id]
	if !ok {
		return nil, nil
	}
	delete(f.profiles, id)
	delete(f.extras, id)
	return models.RestoreProfile(r), nil
}

// Snapshot returns a function restoring the profiles as they are now, for pgtx.NewInMemoryRunner.
func (f *FakeStore) Snapshot() func() {
	f.mu.Lock()
	defer f.mu.Unlock()
	saved := make(map[uuid.UUID]models.Record, len(f.profiles))
	for k, v := range f.profiles {
		saved[k] = v
	}
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.profiles = saved
	}
}
