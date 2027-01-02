// Package secretchangepolicytest provides an in-memory store and the contract both stores satisfy.
package secretchangepolicytest

import (
	"context"
	"slices"
	"sync"

	"github.com/infisical/api/internal/domain/secretsmanager/secretchangepolicy/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretchangepolicy/store"
)

type FakeStore struct {
	mu       sync.Mutex
	policies []models.PolicyRecord
}

func NewFakeStore() *FakeStore { return &FakeStore{} }

// Seed stands in for the approvals domain writing a secret-change policy.
func (f *FakeStore) Seed(_ context.Context, rec models.PolicyRecord) error {
	f.mu.Lock()
	defer f.mu.Unlock()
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
