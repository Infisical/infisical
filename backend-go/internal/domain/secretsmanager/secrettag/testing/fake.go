// Package secrettagtest provides the in-memory Store and the contract every Store must pass.
package secrettagtest

import (
	"context"
	"sort"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secrettag/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secrettag/store"
)

// FakeStore is an in-memory store.Store for service tests.
type FakeStore struct {
	mu   sync.Mutex
	tags map[uuid.UUID]models.Tag
	now  func() time.Time
}

var _ store.Store = (*FakeStore)(nil)

func NewFakeStore() *FakeStore {
	return &FakeStore{tags: map[uuid.UUID]models.Tag{}, now: time.Now}
}

func (f *FakeStore) Create(_ context.Context, tag *models.Tag) (*models.Tag, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	created := *tag
	created.ID = uuid.New()
	created.CreatedAt, created.UpdatedAt = f.now(), f.now()
	if created.CreatedByActorType == "" {
		created.CreatedByActorType = "user"
	}
	f.tags[created.ID] = created
	return &created, nil
}

func (f *FakeStore) FindByID(_ context.Context, id uuid.UUID) (*models.Tag, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if tag, ok := f.tags[id]; ok {
		return &tag, nil
	}
	return nil, nil //nolint:nilnil // see store.Store
}

func (f *FakeStore) FindBySlug(_ context.Context, projectID, slug string) (*models.Tag, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, tag := range f.tags {
		if tag.ProjectID == projectID && tag.Slug == slug {
			return &tag, nil
		}
	}
	return nil, nil //nolint:nilnil // see store.Store
}

func (f *FakeStore) ListByProject(_ context.Context, projectID string) ([]*models.Tag, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := []*models.Tag{}
	for _, tag := range f.tags {
		if tag.ProjectID == projectID {
			out = append(out, &tag)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].CreatedAt.Before(out[j].CreatedAt) })
	return out, nil
}

func (f *FakeStore) CountByProject(ctx context.Context, projectID string) (int, error) {
	tags, err := f.ListByProject(ctx, projectID)
	return len(tags), err
}

func (f *FakeStore) Update(_ context.Context, id uuid.UUID, patch models.Patch) (*models.Tag, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	tag, ok := f.tags[id]
	if !ok {
		return nil, nil //nolint:nilnil // see store.Store
	}
	if patch.Slug != nil {
		tag.Slug = *patch.Slug
	}
	if patch.Color != nil {
		tag.Color = patch.Color
	}
	tag.UpdatedAt = f.now()
	f.tags[id] = tag
	return &tag, nil
}

func (f *FakeStore) Delete(_ context.Context, id uuid.UUID) (*models.Tag, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	tag, ok := f.tags[id]
	if !ok {
		return nil, nil //nolint:nilnil // see store.Store
	}
	delete(f.tags, id)
	return &tag, nil
}
