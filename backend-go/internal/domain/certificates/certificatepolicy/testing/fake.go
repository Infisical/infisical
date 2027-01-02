// Package certificatepolicytest holds an in-memory certificate policy store and the contract every store meets.
package certificatepolicytest

import (
	"context"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certificatepolicy/models"
	"github.com/infisical/api/internal/domain/certificates/certificatepolicy/store"
)

type FakeStore struct {
	mu          sync.Mutex
	policies    map[uuid.UUID]models.Record
	projectOrg  map[string]uuid.UUID
	profiles    map[uuid.UUID][]store.BoundProfile
	certificate map[uuid.UUID]bool
	autoenroll  map[uuid.UUID]bool
	now         time.Time
}

func NewFakeStore() *FakeStore {
	return &FakeStore{
		policies:    map[uuid.UUID]models.Record{},
		projectOrg:  map[string]uuid.UUID{},
		profiles:    map[uuid.UUID][]store.BoundProfile{},
		certificate: map[uuid.UUID]bool{},
		autoenroll:  map[uuid.UUID]bool{},
		now:         time.Date(2025, 1, 1, 0, 0, 0, 0, time.UTC),
	}
}

var _ store.Store = (*FakeStore)(nil)

// AddProject makes a live Certificate Manager project of the org count toward CountInOrgTree.
func (f *FakeStore) AddProject(projectID string, orgID uuid.UUID) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.projectOrg[projectID] = orgID
}

func (f *FakeStore) AddProfile(policyID uuid.UUID, profile store.BoundProfile, microsoftAutoenrollment bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.profiles[policyID] = append(f.profiles[policyID], profile)
	if microsoftAutoenrollment {
		f.autoenroll[policyID] = true
	}
}

func (f *FakeStore) AddCertificate(policyID uuid.UUID) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.certificate[policyID] = true
}

// Snapshot returns a function restoring the policies as they are now, for pgtx.NewInMemoryRunner.
func (f *FakeStore) Snapshot() func() {
	f.mu.Lock()
	defer f.mu.Unlock()
	saved := make(map[uuid.UUID]models.Record, len(f.policies))
	for id, r := range f.policies {
		saved[id] = r
	}
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.policies = saved
	}
}

func (f *FakeStore) Len() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.policies)
}

func (f *FakeStore) FindByID(_ context.Context, id uuid.UUID) (*models.Policy, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r, ok := f.policies[id]
	if !ok {
		return nil, nil
	}
	return models.RestorePolicy(r), nil
}

func (f *FakeStore) FindByName(_ context.Context, projectID, name string) (*models.Policy, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, r := range f.policies {
		if r.ProjectID == projectID && r.Name == name {
			return models.RestorePolicy(r), nil
		}
	}
	return nil, nil
}

func (f *FakeStore) List(_ context.Context, filter store.ListFilter) ([]*models.Policy, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	search := strings.ToLower(filter.Search)
	var records []models.Record
	for _, r := range f.policies {
		if r.ProjectID != filter.ProjectID {
			continue
		}
		if filter.IDs != nil && !slices.Contains(filter.IDs, r.ID.String()) {
			continue
		}
		if search != "" && !strings.Contains(strings.ToLower(r.Name), search) &&
			(r.Description == nil || !strings.Contains(strings.ToLower(*r.Description), search)) {
			continue
		}
		records = append(records, r)
	}
	slices.SortFunc(records, func(a, b models.Record) int { return b.CreatedAt.Compare(a.CreatedAt) })
	policies := make([]*models.Policy, len(records))
	for i, r := range records {
		policies[i] = models.RestorePolicy(r)
	}
	return policies, nil
}

func (f *FakeStore) Create(_ context.Context, p *models.Policy) (*models.Policy, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.now = f.now.Add(time.Second)
	r := p.Record()
	r.CreatedAt, r.UpdatedAt = f.now, f.now
	f.policies[r.ID] = r
	return models.RestorePolicy(r), nil
}

func (f *FakeStore) Update(_ context.Context, p *models.Policy) (*models.Policy, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	existing, ok := f.policies[p.ID()]
	if !ok {
		return nil, nil
	}
	f.now = f.now.Add(time.Second)
	r := p.Record()
	r.ProjectID, r.CreatedAt, r.UpdatedAt = existing.ProjectID, existing.CreatedAt, f.now
	f.policies[r.ID] = r
	return models.RestorePolicy(r), nil
}

func (f *FakeStore) Delete(_ context.Context, id uuid.UUID) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.policies, id)
	return nil
}

func (f *FakeStore) IsInUse(_ context.Context, id uuid.UUID) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.profiles[id]) > 0 || f.certificate[id], nil
}

func (f *FakeStore) BoundProfiles(_ context.Context, id uuid.UUID) ([]store.BoundProfile, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Clone(f.profiles[id]), nil
}

func (f *FakeStore) LockByID(context.Context, uuid.UUID) error { return nil }

func (f *FakeStore) HasMicrosoftAutoenrollmentProfiles(_ context.Context, id uuid.UUID) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.autoenroll[id], nil
}

func (f *FakeStore) CountInOrgTree(_ context.Context, orgID uuid.UUID) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	count := 0
	for _, r := range f.policies {
		if f.projectOrg[r.ProjectID] == orgID {
			count++
		}
	}
	return count, nil
}
