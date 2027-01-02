package auditlogstreamtest

import (
	"context"
	"slices"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/auditlogstream/models"
	"github.com/infisical/api/internal/domain/platform/auditlogstream/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// StoredDelivery is an outbox row as a test sees it.
type StoredDelivery struct {
	ID          int64
	StreamID    uuid.UUID
	OrgID       uuid.UUID
	EventID     uuid.UUID
	Payload     []byte
	Status      models.DeliveryStatus
	Attempts    int
	NextRetryAt time.Time
	LockedAt    *time.Time
	UpdatedAt   time.Time
}

// DeliveryPatch moves a row in time, or into a state only another worker could have put it in.
// Nil fields are left alone.
type DeliveryPatch struct {
	Status      *models.DeliveryStatus
	Attempts    *int
	NextRetryAt *time.Time
	LockedAt    *time.Time
	UpdatedAt   *time.Time
}

// FakeDeliveryStore is an in-memory store.DeliveryStore over the streams of a FakeStore.
type FakeDeliveryStore struct {
	mu      sync.Mutex
	streams *FakeStore
	rows    []StoredDelivery
	nextID  int64
}

var _ store.DeliveryStore = (*FakeDeliveryStore)(nil)

func NewFakeDeliveryStore(streams *FakeStore) *FakeDeliveryStore {
	return &FakeDeliveryStore{streams: streams}
}

// Snapshot captures the store's state; the returned func restores it (pgtx.NewInMemoryRunner).
func (f *FakeDeliveryStore) Snapshot() func() {
	f.mu.Lock()
	defer f.mu.Unlock()
	saved, nextID := slices.Clone(f.rows), f.nextID
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.rows, f.nextID = saved, nextID
	}
}

// Rows are the stream's rows in write order.
func (f *FakeDeliveryStore) Rows(streamID uuid.UUID) []StoredDelivery {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []StoredDelivery
	for i := range f.rows {
		if f.rows[i].StreamID == streamID {
			out = append(out, f.rows[i])
		}
	}
	return out
}

func (f *FakeDeliveryStore) Patch(id int64, patch DeliveryPatch) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for i := range f.rows {
		row := &f.rows[i]
		if row.ID != id {
			continue
		}
		if patch.Status != nil {
			row.Status = *patch.Status
		}
		if patch.Attempts != nil {
			row.Attempts = *patch.Attempts
		}
		if patch.NextRetryAt != nil {
			row.NextRetryAt = *patch.NextRetryAt
		}
		if patch.LockedAt != nil {
			row.LockedAt = patch.LockedAt
		}
		if patch.UpdatedAt != nil {
			row.UpdatedAt = *patch.UpdatedAt
		}
	}
}

func (f *FakeDeliveryStore) InsertMany(_ context.Context, deliveries []store.NewDelivery) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	now := time.Now()
	for _, d := range deliveries {
		held := slices.ContainsFunc(f.rows, func(row StoredDelivery) bool {
			return row.StreamID == d.StreamID && row.EventID == d.EventID
		})
		if held {
			continue
		}
		f.nextID++
		f.rows = append(f.rows, StoredDelivery{
			ID: f.nextID, StreamID: d.StreamID, OrgID: d.OrgID, EventID: d.EventID, Payload: slices.Clone(d.Payload),
			Status: models.DeliveryPending, NextRetryAt: now, UpdatedAt: now,
		})
	}
	return nil
}

func isDue(row *StoredDelivery, now time.Time) bool {
	return slices.Contains(models.DueDeliveryStatuses, row.Status) && !row.NextRetryAt.After(now)
}

func restoreDelivery(row *StoredDelivery) *models.Delivery {
	return models.RestoreDelivery(&models.DeliveryRecord{
		ID: row.ID, StreamID: row.StreamID, OrgID: row.OrgID, Payload: slices.Clone(row.Payload), Attempts: row.Attempts,
	})
}

func (f *FakeDeliveryStore) ClaimBatch(_ context.Context, streamID uuid.UUID, limit int) ([]*models.Delivery, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	now := time.Now()
	var due []*StoredDelivery
	for i := range f.rows {
		if f.rows[i].StreamID == streamID && isDue(&f.rows[i], now) {
			due = append(due, &f.rows[i])
		}
	}
	slices.SortStableFunc(due, func(a, b *StoredDelivery) int {
		if order := a.NextRetryAt.Compare(b.NextRetryAt); order != 0 {
			return order
		}
		return int(a.ID - b.ID)
	})
	claimed := make([]*models.Delivery, 0, min(limit, len(due)))
	for _, row := range due[:min(limit, len(due))] {
		row.Status, row.LockedAt, row.UpdatedAt = models.DeliveryProcessing, &now, now
		claimed = append(claimed, restoreDelivery(row))
	}
	return claimed, nil
}

func (f *FakeDeliveryStore) SaveOutcomes(_ context.Context, deliveries []*models.Delivery) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	now := time.Now()
	for _, d := range deliveries {
		at := slices.IndexFunc(f.rows, func(row StoredDelivery) bool { return row.ID == d.ID() })
		if at < 0 {
			continue
		}
		row := &f.rows[at]
		switch d.Outcome() {
		case models.OutcomeDelivered:
			row.Status, row.LockedAt, row.UpdatedAt = models.DeliveryDelivered, nil, now
		case models.OutcomeRetry:
			delay, _ := d.DrawRetryDelay()
			row.Status, row.LockedAt, row.UpdatedAt = models.DeliveryRetry, nil, now
			row.Attempts++
			row.NextRetryAt = now.Add(delay)
		case models.OutcomeDropped:
			f.rows = slices.Delete(f.rows, at, at+1)
		}
	}
	return nil
}

func (f *FakeDeliveryStore) LockStaleClaims(_ context.Context, threshold time.Duration, limit int) ([]*models.Delivery, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	cutoff := time.Now().Add(-threshold)
	var stale []*StoredDelivery
	for i := range f.rows {
		row := &f.rows[i]
		if row.Status == models.DeliveryProcessing && row.LockedAt != nil && row.LockedAt.Before(cutoff) {
			stale = append(stale, row)
		}
	}
	slices.SortStableFunc(stale, func(a, b *StoredDelivery) int { return a.LockedAt.Compare(*b.LockedAt) })
	out := make([]*models.Delivery, 0, min(limit, len(stale)))
	for _, row := range stale[:min(limit, len(stale))] {
		out = append(out, restoreDelivery(row))
	}
	return out, nil
}

func (f *FakeDeliveryStore) ListStreamsWithOverdueDeliveries(ctx context.Context, _ pgtx.ReadFrom) ([]store.StreamRef, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	now := time.Now()
	var refs []store.StreamRef
	seen := map[uuid.UUID]bool{}
	for i := range f.rows {
		row := &f.rows[i]
		if seen[row.StreamID] || !isDue(row, now) {
			continue
		}
		seen[row.StreamID] = true
		stream, err := f.streams.FindByID(ctx, row.StreamID, pgtx.Primary)
		if err != nil {
			return nil, err
		}
		if stream != nil {
			refs = append(refs, store.StreamRef{StreamID: stream.ID(), OrgID: stream.OrgID(), Provider: string(stream.Provider())})
		}
	}
	return refs, nil
}

func (f *FakeDeliveryStore) deleteWhere(limit int, match func(*StoredDelivery) (bool, error)) (int, error) {
	deleted := 0
	kept := f.rows[:0:0]
	for i := range f.rows {
		matched := false
		if deleted < limit {
			var err error
			if matched, err = match(&f.rows[i]); err != nil {
				return 0, err
			}
		}
		if matched {
			deleted++
			continue
		}
		kept = append(kept, f.rows[i])
	}
	f.rows = kept
	return deleted, nil
}

func (f *FakeDeliveryStore) DeleteDeliveredOlderThan(_ context.Context, retention time.Duration, batchSize int) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	cutoff := time.Now().Add(-retention)
	return f.deleteWhere(batchSize, func(row *StoredDelivery) (bool, error) {
		return row.Status == models.DeliveryDelivered && row.UpdatedAt.Before(cutoff), nil
	})
}

func (f *FakeDeliveryStore) DeleteOrphanedBatch(ctx context.Context, batchSize int) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.deleteWhere(batchSize, func(row *StoredDelivery) (bool, error) {
		stream, err := f.streams.FindByID(ctx, row.StreamID, pgtx.Primary)
		return stream == nil, err
	})
}
