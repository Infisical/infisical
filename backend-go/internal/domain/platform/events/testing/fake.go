// Package eventstest provides the in-memory outbox store, the contract every
// store must pass, and fakes for code that emits events.
package eventstest

import (
	"context"
	"encoding/json"
	"slices"
	"sort"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/events/models"
	"github.com/infisical/api/internal/domain/platform/events/store"
)

// Row is a stored entry with the bookkeeping columns the models do not expose.
type Row struct {
	ID          int64
	Consumer    string
	EventID     uuid.UUID
	EventType   string
	Payload     json.RawMessage
	OccurredAt  time.Time
	Status      models.Status
	Attempts    int
	NextRetryAt time.Time
	LockedAt    *time.Time
	LockToken   *uuid.UUID
	LastError   *string
	UpdatedAt   time.Time
}

// FakeStore is an in-memory store.Store. It reads Now on every call, like
// NOW() in Postgres, so a test moves time by replacing it.
type FakeStore struct {
	mu     sync.Mutex
	rows   []Row
	nextID int64
	Now    func() time.Time
}

var _ store.Store = (*FakeStore)(nil)

func NewFakeStore() *FakeStore { return &FakeStore{nextID: 1, Now: time.Now} }

func (r *Row) model() *models.Entry {
	return models.RestoreEntry(models.EntryRecord{
		ID: r.ID, Consumer: r.Consumer, EventID: r.EventID, EventType: r.EventType, Payload: r.Payload,
		OccurredAt: r.OccurredAt, Status: r.Status, Attempts: r.Attempts, LastError: r.LastError,
	})
}

func (r *Row) isDue(now time.Time) bool {
	return (r.Status == models.StatusPending || r.Status == models.StatusRetry) && !r.NextRetryAt.After(now)
}

func (r *Row) isHeldBy(lockToken uuid.UUID) bool {
	return r.Status == models.StatusProcessing && r.LockToken != nil && *r.LockToken == lockToken
}

func (f *FakeStore) Insert(_ context.Context, deliveries []store.Delivery) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	now := f.Now()
	for _, delivery := range deliveries {
		exists := slices.ContainsFunc(f.rows, func(r Row) bool {
			return r.Consumer == delivery.Consumer && r.EventID == delivery.Event.ID()
		})
		if exists {
			continue
		}
		f.rows = append(f.rows, Row{
			ID: f.nextID, Consumer: delivery.Consumer, EventID: delivery.Event.ID(), EventType: delivery.Event.Type(),
			Payload: slices.Clone(delivery.Event.Data()), OccurredAt: delivery.Event.OccurredAt(),
			Status: models.StatusPending, NextRetryAt: now, UpdatedAt: now,
		})
		f.nextID++
	}
	return nil
}

func (f *FakeStore) FindDueConsumers(_ context.Context, consumers []string) ([]string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	now := f.Now()
	var due []string
	for i := range f.rows {
		r := &f.rows[i]
		if slices.Contains(consumers, r.Consumer) && r.isDue(now) && !slices.Contains(due, r.Consumer) {
			due = append(due, r.Consumer)
		}
	}
	return due, nil
}

func (f *FakeStore) FindOldestPendingAges(_ context.Context) ([]store.PendingAge, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	now := f.Now()
	oldest := map[string]time.Time{}
	var order []string
	for i := range f.rows {
		r := &f.rows[i]
		if r.Status == models.StatusDelivered || r.Status == models.StatusFailed {
			continue
		}
		current, seen := oldest[r.Consumer]
		if !seen {
			order = append(order, r.Consumer)
		}
		if !seen || r.OccurredAt.Before(current) {
			oldest[r.Consumer] = r.OccurredAt
		}
	}
	ages := make([]store.PendingAge, len(order))
	for i, consumer := range order {
		ages[i] = store.PendingAge{Consumer: consumer, Age: now.Sub(oldest[consumer])}
	}
	return ages, nil
}

func (f *FakeStore) ClaimBatch(_ context.Context, consumer string, limit int) (*models.Claim, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	now := f.Now()
	lockToken := uuid.New()
	var claimed []*models.Entry
	for i := range f.rows {
		r := &f.rows[i]
		if len(claimed) == limit {
			break
		}
		if r.Consumer != consumer || !r.isDue(now) {
			continue
		}
		r.Status, r.LockedAt, r.LockToken, r.UpdatedAt = models.StatusProcessing, &now, &lockToken, now
		claimed = append(claimed, r.model())
	}
	return models.RestoreClaim(lockToken, claimed), nil
}

func (f *FakeStore) ExtendClaim(_ context.Context, claim *models.Claim) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	now := f.Now()
	ids := claim.EntryIDs()
	for i := range f.rows {
		r := &f.rows[i]
		if slices.Contains(ids, r.ID) && r.isHeldBy(claim.LockToken()) {
			r.LockedAt, r.UpdatedAt = &now, now
		}
	}
	return nil
}

func (f *FakeStore) SaveSettled(_ context.Context, claim *models.Claim) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	lockToken := claim.LockToken()
	return f.saveOutcomes(claim.Entries(), &lockToken), nil
}

func (f *FakeStore) LockStaleClaims(_ context.Context, threshold time.Duration, limit int) ([]*models.Entry, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	cutoff := f.Now().Add(-threshold)
	var stale []Row
	for _, r := range f.rows {
		if r.Status == models.StatusProcessing && r.LockedAt != nil && r.LockedAt.Before(cutoff) {
			stale = append(stale, r)
		}
	}
	sort.SliceStable(stale, func(i, j int) bool { return stale[i].LockedAt.Before(*stale[j].LockedAt) })
	if len(stale) > limit {
		stale = stale[:limit]
	}
	entries := make([]*models.Entry, len(stale))
	for i := range stale {
		entries[i] = stale[i].model()
	}
	return entries, nil
}

func (f *FakeStore) SaveExpired(_ context.Context, entries []*models.Entry) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.saveOutcomes(entries, nil)
	return nil
}

func (f *FakeStore) DeleteTerminalOlderThan(_ context.Context, deliveredBefore, failedBefore time.Time, batchSize int) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	deleted := 0
	kept := make([]Row, 0, len(f.rows))
	for _, r := range f.rows {
		expired := (r.Status == models.StatusDelivered && r.UpdatedAt.Before(deliveredBefore)) ||
			(r.Status == models.StatusFailed && r.UpdatedAt.Before(failedBefore))
		if expired && deleted < batchSize {
			deleted++
			continue
		}
		kept = append(kept, r)
	}
	f.rows = kept
	return deleted, nil
}

func (f *FakeStore) saveOutcomes(entries []*models.Entry, heldBy *uuid.UUID) int {
	now := f.Now()
	saved := 0
	for _, entry := range entries {
		for i := range f.rows {
			r := &f.rows[i]
			if r.ID != entry.ID() || (heldBy != nil && !r.isHeldBy(*heldBy)) {
				continue
			}
			rec := entry.Record()
			r.Status, r.Attempts, r.LastError = rec.Status, rec.Attempts, rec.LastError
			r.LockedAt, r.LockToken, r.UpdatedAt = nil, nil, now
			if delay, waiting := entry.DrawRetryDelay(); waiting {
				r.NextRetryAt = now.Add(delay)
			}
			saved++
		}
	}
	return saved
}

// All returns copies of the rows in write order; an empty consumer means every row.
func (f *FakeStore) All(consumer string) []Row {
	f.mu.Lock()
	defer f.mu.Unlock()
	var rows []Row
	for _, r := range f.rows {
		if consumer == "" || r.Consumer == consumer {
			rows = append(rows, r)
		}
	}
	return rows
}

// Patch changes a row in place: moves it in time, or into a state only another worker could have put it in.
func (f *FakeStore) Patch(id int64, change func(row *Row)) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for i := range f.rows {
		if f.rows[i].ID == id {
			change(&f.rows[i])
		}
	}
}

// ElapseBackoff makes every waiting row due now.
func (f *FakeStore) ElapseBackoff() {
	f.mu.Lock()
	defer f.mu.Unlock()
	for i := range f.rows {
		f.rows[i].NextRetryAt = time.Time{}
	}
}

// Snapshot captures the rows and returns a function that puts them back, for pgtx.NewInMemoryRunner.
func (f *FakeStore) Snapshot() (restore func()) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rows, nextID := slices.Clone(f.rows), f.nextID
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.rows, f.nextID = rows, nextID
	}
}
