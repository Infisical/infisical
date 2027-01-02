// Package secretvalidationruletest holds the in-memory store and the store contract.
package secretvalidationruletest

import (
	"context"
	"maps"
	"slices"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretvalidationrule/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretvalidationrule/store"
)

// FakeStore is an in-memory store.Store. Environments must be registered with AddEnvironment.
type FakeStore struct {
	mu    sync.Mutex
	rules map[uuid.UUID]models.RuleRecord
	envs  map[uuid.UUID]models.Environment
}

var _ store.Store = (*FakeStore)(nil)

func NewFakeStore() *FakeStore {
	return &FakeStore{rules: map[uuid.UUID]models.RuleRecord{}, envs: map[uuid.UUID]models.Environment{}}
}

func (f *FakeStore) AddEnvironment(env models.Environment) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.envs[env.ID] = env
}

// Snapshot captures the current state; calling the result restores it.
func (f *FakeStore) Snapshot() func() {
	f.mu.Lock()
	defer f.mu.Unlock()
	rules := maps.Clone(f.rules)
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.rules = rules
	}
}

func (f *FakeStore) Len() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.rules)
}

func (f *FakeStore) restore(rec models.RuleRecord) *models.Rule {
	if rec.Environment != nil {
		env := f.envs[rec.Environment.ID]
		rec.Environment = &env
	}
	return models.RestoreRule(rec)
}

func (f *FakeStore) FindByID(_ context.Context, id uuid.UUID) (*models.Rule, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.rules[id]
	if !ok {
		return nil, nil
	}
	return f.restore(rec), nil
}

func (f *FakeStore) List(_ context.Context, filter store.Filter) ([]*models.Rule, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []models.RuleRecord
	for _, rec := range f.rules {
		if rec.ProjectID != filter.ProjectID || filter.Type != nil && rec.Type != *filter.Type || filter.ActiveOnly && !rec.IsActive {
			continue
		}
		out = append(out, rec)
	}
	slices.SortFunc(out, func(a, b models.RuleRecord) int { return a.CreatedAt.Compare(b.CreatedAt) })
	rules := make([]*models.Rule, len(out))
	for i, rec := range out {
		rules[i] = f.restore(rec)
	}
	return rules, nil
}

func (f *FakeStore) CountInEnv(_ context.Context, projectID string, envID *uuid.UUID) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, rec := range f.rules {
		var recEnv *uuid.UUID
		if rec.Environment != nil {
			recEnv = &rec.Environment.ID
		}
		if rec.ProjectID == projectID && (recEnv == nil && envID == nil || recEnv != nil && envID != nil && *recEnv == *envID) {
			n++
		}
	}
	return n, nil
}

func (f *FakeStore) Create(_ context.Context, r store.NewRule) (*models.Rule, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	now := time.Now().UTC()
	rec := models.RuleRecord{ID: uuid.New(), Name: r.Name, Description: r.Description, ProjectID: r.ProjectID,
		SecretPath: r.SecretPath, Type: r.Type, IsActive: r.IsActive, EncryptedInputs: r.EncryptedInputs, CreatedAt: now, UpdatedAt: now}
	if r.EnvID != nil {
		rec.Environment = &models.Environment{ID: *r.EnvID}
	}
	f.rules[rec.ID] = rec
	return f.restore(rec), nil
}

func (f *FakeStore) Update(_ context.Context, id uuid.UUID, p store.Patch) (*models.Rule, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.rules[id]
	if !ok {
		return nil, nil
	}
	if p.Name != nil {
		rec.Name = *p.Name
	}
	if p.Description != nil {
		rec.Description = *p.Description
	}
	if p.SetEnv {
		rec.Environment = nil
		if p.EnvID != nil {
			rec.Environment = &models.Environment{ID: *p.EnvID}
		}
	}
	if p.SecretPath != nil {
		rec.SecretPath = *p.SecretPath
	}
	if p.IsActive != nil {
		rec.IsActive = *p.IsActive
	}
	rec.EncryptedInputs = p.EncryptedInputs
	rec.UpdatedAt = time.Now().UTC()
	f.rules[id] = rec
	return f.restore(rec), nil
}

func (f *FakeStore) Delete(_ context.Context, id uuid.UUID) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.rules, id)
	return nil
}
