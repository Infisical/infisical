// Package projectenvtest holds the in-memory environment store and the contract both stores meet.
package projectenvtest

import (
	"context"
	"slices"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/projectenv/models"
	"github.com/infisical/api/internal/domain/platform/projectenv/store"
)

type FakeStore struct {
	mu   sync.Mutex
	rows map[uuid.UUID]models.Record
}

func NewFakeStore() *FakeStore { return &FakeStore{rows: map[uuid.UUID]models.Record{}} }

// Snapshot returns a function that puts the store back as it is now.
func (f *FakeStore) Snapshot() func() {
	f.mu.Lock()
	defer f.mu.Unlock()
	saved := make(map[uuid.UUID]models.Record, len(f.rows))
	for id, rec := range f.rows {
		saved[id] = rec
	}
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.rows = saved
	}
}

// All returns every row by position, for tests asserting state.
func (f *FakeStore) All(projectID string) []models.Record {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []models.Record
	for _, rec := range f.rows {
		if rec.ProjectID == projectID {
			out = append(out, rec)
		}
	}
	for i := range out {
		for j := i + 1; j < len(out); j++ {
			if out[j].Position < out[i].Position {
				out[i], out[j] = out[j], out[i]
			}
		}
	}
	return out
}

func (f *FakeStore) find(match func(models.Record) bool) (*models.Environment, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, rec := range f.rows {
		if match(rec) {
			return models.Restore(rec), nil
		}
	}
	return nil, nil
}

func (f *FakeStore) FindByID(_ context.Context, id uuid.UUID) (*models.Environment, error) {
	return f.find(func(r models.Record) bool { return r.ID == id && r.DeleteAfter == nil })
}

func (f *FakeStore) FindInProject(_ context.Context, id uuid.UUID, projectID string) (*models.Environment, error) {
	return f.find(func(r models.Record) bool { return r.ID == id && r.ProjectID == projectID && r.DeleteAfter == nil })
}

func (f *FakeStore) FindBySlug(_ context.Context, projectID, slug string) (*models.Environment, error) {
	return f.find(func(r models.Record) bool { return r.ProjectID == projectID && r.Slug == slug && r.DeleteAfter == nil })
}

func (f *FakeStore) FindAtPosition(_ context.Context, projectID string, position int) (*models.Environment, error) {
	return f.find(func(r models.Record) bool {
		return r.ProjectID == projectID && r.Position == position && r.DeleteAfter == nil
	})
}

func (f *FakeStore) FindIncludingDeleted(_ context.Context, id uuid.UUID) (*models.Environment, error) {
	return f.find(func(r models.Record) bool { return r.ID == id })
}

func (f *FakeStore) FindSlugHolder(_ context.Context, projectID, slug string) (*models.Environment, error) {
	return f.find(func(r models.Record) bool { return r.ProjectID == projectID && r.Slug == slug })
}

func (f *FakeStore) CountLive(_ context.Context, projectID string) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	count := 0
	for _, rec := range f.rows {
		if rec.ProjectID == projectID && rec.DeleteAfter == nil {
			count++
		}
	}
	return count, nil
}

func (f *FakeStore) LastPosition(_ context.Context, projectID string) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	last := 0
	for _, rec := range f.rows {
		if rec.ProjectID == projectID && rec.Position > last {
			last = rec.Position
		}
	}
	return last, nil
}

func (f *FakeStore) Insert(_ context.Context, env store.NewEnvironment) (*models.Environment, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	now := time.Now()
	rec := models.Record{
		ID: uuid.New(), Name: env.Name, Slug: env.Slug, Position: env.Position, ProjectID: env.ProjectID,
		CreatedAt: now, UpdatedAt: now,
	}
	f.rows[rec.ID] = rec
	return models.Restore(rec), nil
}

func (f *FakeStore) Update(_ context.Context, id uuid.UUID, patch store.Patch) (*models.Environment, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.rows[id]
	if !ok {
		return nil, nil
	}
	if patch.Name != nil {
		rec.Name = *patch.Name
	}
	if patch.Slug != nil {
		rec.Slug = *patch.Slug
	}
	if patch.Position != nil {
		rec.Position = *patch.Position
	}
	f.rows[id] = rec
	return models.Restore(rec), nil
}

func (f *FakeStore) shift(projectID string, by int, match func(position int) bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for id, rec := range f.rows {
		if rec.ProjectID == projectID && match(rec.Position) {
			rec.Position += by
			f.rows[id] = rec
		}
	}
}

func (f *FakeStore) ShiftPositionsFrom(_ context.Context, projectID string, position int) error {
	f.shift(projectID, 1, func(p int) bool { return p >= position })
	return nil
}

func (f *FakeStore) MovePositions(ctx context.Context, projectID string, from, to int) error {
	switch {
	case to == -1:
		return f.ClosePositionGap(ctx, projectID, from)
	case to > from:
		f.shift(projectID, -1, func(p int) bool { return p <= to && p > from })
	default:
		f.shift(projectID, 1, func(p int) bool { return p >= to && p < from })
	}
	return nil
}

func (f *FakeStore) ClosePositionGap(_ context.Context, projectID string, position int) error {
	f.shift(projectID, -1, func(p int) bool { return p > position })
	return nil
}

func (f *FakeStore) SoftDelete(_ context.Context, id uuid.UUID, projectID string, deleteAfter, softDeletedAt time.Time, by store.DeletedBy, position int) (*models.Environment, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.rows[id]
	if !ok || rec.ProjectID != projectID || rec.DeleteAfter != nil {
		return nil, nil
	}
	rec.DeleteAfter, rec.SoftDeletedAt = &deleteAfter, &softDeletedAt
	rec.DeletedByUserID, rec.DeletedByIdentityID, rec.Position = by.UserID, by.IdentityID, position
	f.rows[id] = rec
	return models.Restore(rec), nil
}

func (f *FakeStore) Restore(_ context.Context, id uuid.UUID, projectID string, position int, now time.Time) (*models.Environment, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.rows[id]
	if !ok || rec.ProjectID != projectID || rec.DeleteAfter == nil || !rec.DeleteAfter.After(now) {
		return nil, nil
	}
	rec.DeleteAfter, rec.SoftDeletedAt, rec.DeletedByUserID, rec.DeletedByIdentityID = nil, nil, nil, nil
	rec.Position = position
	f.rows[id] = rec
	return models.Restore(rec), nil
}

func (f *FakeStore) Delete(_ context.Context, id uuid.UUID, projectID string) (*models.Environment, error) {
	return f.delete(id, projectID, func(*models.Environment) bool { return true })
}

func (f *FakeStore) DeleteIfExpired(_ context.Context, id uuid.UUID, projectID string, now time.Time) (*models.Environment, error) {
	return f.delete(id, projectID, func(env *models.Environment) bool { return env.IsExpired(now) })
}

func (f *FakeStore) delete(id uuid.UUID, projectID string, canDelete func(*models.Environment) bool) (*models.Environment, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.rows[id]
	if !ok || rec.ProjectID != projectID {
		return nil, nil
	}
	env := models.Restore(rec)
	if !canDelete(env) {
		return nil, nil
	}
	delete(f.rows, id)
	return env, nil
}

func (f *FakeStore) ListExpired(_ context.Context, now time.Time, limit int) ([]*models.Environment, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var expired []*models.Environment
	for _, rec := range f.rows {
		if env := models.Restore(rec); env.IsExpired(now) {
			expired = append(expired, env)
		}
	}
	slices.SortFunc(expired, func(a, b *models.Environment) int {
		return a.Record().DeleteAfter.Compare(*b.Record().DeleteAfter)
	})
	return expired[:min(limit, len(expired))], nil
}
