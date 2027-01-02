// Package secretchangepolicytest provides an in-memory store and the contract both stores satisfy.
package secretchangepolicytest

import (
	"context"

	"github.com/google/uuid"
	"slices"
	"sync"

	"github.com/infisical/api/internal/domain/secretsmanager/secretchangepolicy/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretchangepolicy/store"
)

type FakeStore struct {
	mu       sync.Mutex
	policies []models.PolicyRecord
	envs     map[uuid.UUID]models.Environment
}

func NewFakeStore() *FakeStore { return &FakeStore{envs: map[uuid.UUID]models.Environment{}} }

// AddEnvironment registers an environment placements can name.
func (f *FakeStore) AddEnvironment(env models.Environment) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.envs[env.ID] = env
}

// Seed stands in for the approvals domain writing a secret-change policy.
func (f *FakeStore) Seed(_ context.Context, rec models.PolicyRecord) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, env := range rec.Environments {
		f.envs[env.ID] = env.Environment
	}
	f.policies = append(f.policies, rec)
	return nil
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
			envs = slices.DeleteFunc(envs, func(e models.GovernedEnvironment) bool { return e.ID != *filter.EnvID })
		}
		if len(envs) == 0 {
			continue
		}
		rec.Environments = envs
		out = append(out, models.Restore(rec))
	}
	slices.SortStableFunc(out, func(a, b *models.Policy) int { return a.CreatedAt().Compare(b.CreatedAt()) })
	return out, nil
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

// Remove stands in for the approvals domain deleting a policy.
func (f *FakeStore) Remove(id string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.policies = slices.DeleteFunc(f.policies, func(r models.PolicyRecord) bool { return r.ID.String() == id })
}

func (f *FakeStore) FindForPath(ctx context.Context, envIDs []uuid.UUID, secretPath string, excludeID *uuid.UUID) (*models.Policy, error) {
	wanted := models.CanonicalizePattern(secretPath)
	all, _ := f.Find(ctx, store.Filter{})
	for _, p := range all {
		if excludeID != nil && p.ID() == *excludeID {
			continue
		}
		for _, env := range p.Record().Environments {
			if slices.Contains(envIDs, env.ID) && models.CanonicalizePattern(env.SecretPath) == wanted {
				return p, nil
			}
		}
	}
	return nil, nil
}

func (f *FakeStore) CountPoliciesByEnvIDs(_ context.Context, envIDs []uuid.UUID) (map[uuid.UUID]int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := map[uuid.UUID]int{}
	for _, rec := range f.policies {
		for _, env := range rec.Environments {
			if slices.Contains(envIDs, env.ID) {
				out[env.ID]++
			}
		}
	}
	return out, nil
}

func (f *FakeStore) ReplacePlacements(_ context.Context, policyID uuid.UUID, placements []store.Placement) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	for i := range f.policies {
		if f.policies[i].ID != policyID {
			continue
		}
		envs := make([]models.GovernedEnvironment, len(placements))
		for j, pl := range placements {
			envs[j] = models.GovernedEnvironment{Environment: f.envs[pl.EnvID], SecretPath: pl.SecretPath}
		}
		f.policies[i].Environments = envs
	}
	return nil
}
