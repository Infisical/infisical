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
	tags map[uuid.UUID]models.Record
	seq  int
}

var _ store.Store = (*FakeStore)(nil)

func NewFakeStore() *FakeStore {
	return &FakeStore{tags: map[uuid.UUID]models.Record{}, seq: 0}
}

// tick returns strictly increasing times so creation order is stable without sleeping.
func (f *FakeStore) tick() time.Time {
	f.seq++
	return time.Unix(0, 0).Add(time.Duration(f.seq) * time.Millisecond)
}

func (f *FakeStore) Create(_ context.Context, tag *models.Tag) (*models.Tag, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec := tag.Record()
	rec.CreatedAt = f.tick()
	rec.UpdatedAt = rec.CreatedAt
	f.tags[rec.ID] = rec
	return models.Restore(rec), nil
}

func (f *FakeStore) FindByID(_ context.Context, id uuid.UUID) (*models.Tag, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if rec, ok := f.tags[id]; ok {
		return models.Restore(rec), nil
	}
	return nil, nil //nolint:nilnil // see store.Store
}

func (f *FakeStore) FindBySlug(_ context.Context, projectID, slug string) (*models.Tag, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, rec := range f.tags {
		if rec.ProjectID == projectID && rec.Slug == slug {
			return models.Restore(rec), nil
		}
	}
	return nil, nil //nolint:nilnil // see store.Store
}

func (f *FakeStore) ListByProject(_ context.Context, projectID string) ([]*models.Tag, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	recs := []models.Record{}
	for _, rec := range f.tags {
		if rec.ProjectID == projectID {
			recs = append(recs, rec)
		}
	}
	sort.Slice(recs, func(i, j int) bool { return recs[i].CreatedAt.Before(recs[j].CreatedAt) })
	out := make([]*models.Tag, len(recs))
	for i := range recs {
		out[i] = models.Restore(recs[i])
	}
	return out, nil
}

func (f *FakeStore) CountByProject(ctx context.Context, projectID string) (int, error) {
	tags, err := f.ListByProject(ctx, projectID)
	return len(tags), err
}

func (f *FakeStore) Save(_ context.Context, tag *models.Tag) (*models.Tag, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	stored, ok := f.tags[tag.ID()]
	if !ok {
		return nil, nil //nolint:nilnil // see store.Store
	}
	rec := tag.Record()
	stored.Slug, stored.Color, stored.UpdatedAt = rec.Slug, rec.Color, f.tick()
	f.tags[stored.ID] = stored
	return models.Restore(stored), nil
}

func (f *FakeStore) Delete(_ context.Context, id uuid.UUID) (*models.Tag, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.tags[id]
	if !ok {
		return nil, nil //nolint:nilnil // see store.Store
	}
	delete(f.tags, id)
	return models.Restore(rec), nil
}
