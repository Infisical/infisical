// Package webhooktest provides the in-memory Store and the contract every Store must pass.
package webhooktest

import (
	"context"
	"slices"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/webhook/models"
	"github.com/infisical/api/internal/domain/secretsmanager/webhook/store"
)

// FakeStore is an in-memory store.Store for service tests.
type FakeStore struct {
	mu    sync.Mutex
	hooks map[uuid.UUID]models.Record
	envs  map[string][]models.Environment
	seq   int
}

var _ store.Store = (*FakeStore)(nil)

func NewFakeStore() *FakeStore {
	return &FakeStore{hooks: map[uuid.UUID]models.Record{}, envs: map[string][]models.Environment{}}
}

// AddEnvironment makes an environment of the project visible to FindEnvironment.
func (f *FakeStore) AddEnvironment(projectID string, env models.Environment) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.envs[projectID] = append(f.envs[projectID], env)
}

// tick returns strictly increasing times so creation order is stable without sleeping.
func (f *FakeStore) tick() time.Time {
	f.seq++
	return time.Unix(0, 0).Add(time.Duration(f.seq) * time.Millisecond)
}

func clone(rec models.Record) *models.Webhook {
	rec.FilteredEvents = slices.Clone(rec.FilteredEvents)
	return models.Restore(rec)
}

func (f *FakeStore) Create(_ context.Context, hook *models.Webhook) (*models.Webhook, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec := hook.Record()
	rec.CreatedAt = f.tick()
	rec.UpdatedAt = rec.CreatedAt
	f.hooks[rec.ID] = rec
	return clone(rec), nil
}

func (f *FakeStore) FindByID(_ context.Context, id uuid.UUID) (*models.Webhook, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.hooks[id]
	if !ok {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	return clone(rec), nil
}

func (f *FakeStore) List(_ context.Context, projectID, environment, secretPath string) ([]*models.Webhook, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var recs []models.Record
	for _, rec := range f.hooks {
		if rec.ProjectID != projectID || (environment != "" && rec.Environment.Slug != environment) ||
			(secretPath != "" && rec.SecretPath != secretPath) {
			continue
		}
		recs = append(recs, rec)
	}
	slices.SortFunc(recs, func(a, b models.Record) int { return a.CreatedAt.Compare(b.CreatedAt) })
	out := make([]*models.Webhook, len(recs))
	for i := range recs {
		out[i] = clone(recs[i])
	}
	return out, nil
}

func (f *FakeStore) CountByProject(_ context.Context, projectID string) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, rec := range f.hooks {
		if rec.ProjectID == projectID {
			n++
		}
	}
	return n, nil
}

func (f *FakeStore) FindEnvironment(_ context.Context, projectID, slug string) (*models.Environment, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, env := range f.envs[projectID] {
		if env.Slug == slug {
			return &env, nil
		}
	}
	return nil, nil //nolint:nilnil // absent row is not an error, see Store
}

func (f *FakeStore) Save(_ context.Context, hook *models.Webhook) (*models.Webhook, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec := hook.Record()
	old, ok := f.hooks[rec.ID]
	if !ok {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	old.IsDisabled, old.FilteredEvents = rec.IsDisabled, slices.Clone(rec.FilteredEvents)
	old.LastStatus, old.LastRunErrorMessage = rec.LastStatus, rec.LastRunErrorMessage
	old.UpdatedAt = f.tick()
	f.hooks[rec.ID] = old
	return clone(old), nil
}

func (f *FakeStore) Delete(_ context.Context, id uuid.UUID) (*models.Webhook, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.hooks[id]
	if !ok {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	delete(f.hooks, id)
	return clone(rec), nil
}
