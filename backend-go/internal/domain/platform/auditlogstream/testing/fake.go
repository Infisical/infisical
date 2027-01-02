// Package auditlogstreamtest holds the in-memory stream store and the contract every Store passes.
package auditlogstreamtest

import (
	"context"
	"maps"
	"slices"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/auditlogstream/models"
	"github.com/infisical/api/internal/domain/platform/auditlogstream/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// FakeStore is an in-memory store.Store.
type FakeStore struct {
	mu      sync.Mutex
	streams map[uuid.UUID]*models.Record
}

var _ store.Store = (*FakeStore)(nil)

func NewFakeStore() *FakeStore { return &FakeStore{streams: map[uuid.UUID]*models.Record{}} }

// Snapshot captures the store's state; the returned func restores it (pgtx.NewInMemoryRunner).
func (f *FakeStore) Snapshot() func() {
	f.mu.Lock()
	defer f.mu.Unlock()
	saved := maps.Clone(f.streams)
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.streams = saved
	}
}

// Count is how many streams the store holds.
func (f *FakeStore) Count() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.streams)
}

func restore(rec *models.Record) (*models.Stream, error) {
	if rec == nil {
		return nil, nil //nolint:nilnil // absent row is not an error, see store.Store
	}
	copied := *rec
	return models.RestoreStream(&copied)
}

func (f *FakeStore) Insert(_ context.Context, stream *models.Stream) (*models.Stream, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec := stream.Record()
	f.streams[rec.ID] = rec
	return restore(rec)
}

func (f *FakeStore) Update(_ context.Context, stream *models.Stream) (*models.Stream, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec := stream.Record()
	current, ok := f.streams[rec.ID]
	if !ok {
		return nil, nil //nolint:nilnil // absent row is not an error, see store.Store
	}
	rec.OrgID, rec.Provider, rec.CreatedAt, rec.UpdatedAt = current.OrgID, current.Provider, current.CreatedAt, time.Now()
	f.streams[rec.ID] = rec
	return restore(rec)
}

func (f *FakeStore) DeleteByID(_ context.Context, id uuid.UUID) (*models.Stream, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec := f.streams[id]
	delete(f.streams, id)
	return restore(rec)
}

func (f *FakeStore) FindByID(_ context.Context, id uuid.UUID, _ pgtx.ReadFrom) (*models.Stream, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return restore(f.streams[id])
}

func (f *FakeStore) FindByIDForUpdate(ctx context.Context, id uuid.UUID) (*models.Stream, error) {
	return f.FindByID(ctx, id, pgtx.Primary)
}

func (f *FakeStore) ListByOrg(ctx context.Context, orgID uuid.UUID, from pgtx.ReadFrom) ([]*models.Stream, error) {
	return f.ListByOrgIDs(ctx, []uuid.UUID{orgID}, from)
}

func (f *FakeStore) ListByOrgIDs(_ context.Context, orgIDs []uuid.UUID, _ pgtx.ReadFrom) ([]*models.Stream, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var streams []*models.Stream
	for _, rec := range f.streams {
		if !slices.Contains(orgIDs, rec.OrgID) {
			continue
		}
		stream, err := restore(rec)
		if err != nil {
			return nil, err
		}
		streams = append(streams, stream)
	}
	slices.SortFunc(streams, func(a, b *models.Stream) int { return a.CreatedAt().Compare(b.CreatedAt()) })
	return streams, nil
}

func (f *FakeStore) MarkFailing(_ context.Context, id uuid.UUID, errorMessage string) (*time.Time, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.streams[id]
	if !ok {
		return nil, nil //nolint:nilnil // nothing to mark
	}
	updated := *rec
	updated.LastDeliveryError = &errorMessage
	var edge *time.Time
	if rec.FailingSince == nil {
		now := time.Now()
		updated.FailingSince, edge = &now, &now
	}
	f.streams[id] = &updated
	return edge, nil
}

func (f *FakeStore) ClearFailing(_ context.Context, id uuid.UUID) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if rec, ok := f.streams[id]; ok && rec.FailingSince != nil {
		updated := *rec
		updated.FailingSince, updated.LastDeliveryError = nil, nil
		f.streams[id] = &updated
	}
	return nil
}
