// Package accessapprovalpolicytest provides an in-memory store and the contract both stores satisfy.
package accessapprovalpolicytest

import (
	"context"
	"slices"
	"sync"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/accessapprovalpolicy/models"
	"github.com/infisical/api/internal/domain/secretsmanager/accessapprovalpolicy/store"
)

type FakeStore struct {
	mu       sync.Mutex
	policies []models.PolicyRecord
	envs     map[uuid.UUID]models.Environment
}

func NewFakeStore() *FakeStore { return &FakeStore{envs: map[uuid.UUID]models.Environment{}} }

// AddEnvironment registers an environment a policy can be placed in.
func (f *FakeStore) AddEnvironment(env models.Environment) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.envs[env.ID] = env
}

// Seed stands in for the approvals domain writing a secret-access policy.
func (f *FakeStore) Seed(_ context.Context, rec models.PolicyRecord) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, env := range rec.Environments {
		f.envs[env.ID] = env
	}
	f.policies = append(f.policies, rec)
	return nil
}

// Update stands in for the approvals domain changing a policy.
func (f *FakeStore) Update(id uuid.UUID, change func(*models.PolicyRecord)) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for i := range f.policies {
		if f.policies[i].ID == id {
			change(&f.policies[i])
		}
	}
}

// Remove stands in for the approvals domain deleting a policy.
func (f *FakeStore) Remove(id uuid.UUID) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.policies = slices.DeleteFunc(f.policies, func(r models.PolicyRecord) bool { return r.ID == id })
}

// Snapshot lets an in-memory runner roll the fake back when a transaction fails.
func (f *FakeStore) Snapshot() func() {
	f.mu.Lock()
	saved := slices.Clone(f.policies)
	f.mu.Unlock()
	return func() {
		f.mu.Lock()
		f.policies = saved
		f.mu.Unlock()
	}
}

func (f *FakeStore) Find(_ context.Context, filter store.Filter) ([]*models.Policy, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []*models.Policy
	for _, rec := range f.policies {
		if filter.PolicyID != nil && rec.ID.String() != *filter.PolicyID ||
			filter.ProjectID != nil && rec.ProjectID != *filter.ProjectID ||
			filter.OrganizationID != nil && rec.OrganizationID != *filter.OrganizationID {
			continue
		}
		envs := slices.Clone(rec.Environments)
		if filter.EnvID != nil {
			envs = slices.DeleteFunc(envs, func(e models.Environment) bool { return e.ID != *filter.EnvID })
		}
		if len(envs) == 0 {
			continue
		}
		rec.Environments = envs
		out = append(out, models.Restore(rec))
	}
	slices.SortStableFunc(out, func(a, b *models.Policy) int { return a.Record().CreatedAt.Compare(b.Record().CreatedAt) })
	return out, nil
}

func (f *FakeStore) FindConflict(_ context.Context, envIDs []uuid.UUID, secretPath string, excludeID *uuid.UUID) (*store.Conflict, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, rec := range f.policies {
		if excludeID != nil && rec.ID == *excludeID || rec.SecretPath != secretPath {
			continue
		}
		for _, env := range rec.Environments {
			if slices.Contains(envIDs, env.ID) {
				return &store.Conflict{PolicyID: rec.ID, EnvID: env.ID}, nil
			}
		}
	}
	return nil, nil
}

func (f *FakeStore) LockEnvironments(context.Context, uuid.UUID) error { return nil }

func (f *FakeStore) ReplaceEnvironments(_ context.Context, policyID uuid.UUID, envIDs []uuid.UUID, secretPath string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	for i := range f.policies {
		if f.policies[i].ID != policyID {
			continue
		}
		envs := make([]models.Environment, len(envIDs))
		for j, id := range envIDs {
			envs[j] = f.envs[id]
		}
		f.policies[i].Environments = envs
		f.policies[i].SecretPath = secretPath
	}
	return nil
}
