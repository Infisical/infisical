// Package usersessiontest holds the in-memory session store for unit tests and the contract every
// store.Store implementation must pass.
package usersessiontest

import (
	"context"
	"sort"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/usersession/models"
	"github.com/infisical/api/internal/domain/platform/usersession/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type FakeStore struct {
	mu   sync.Mutex
	rows map[string]models.Record
	Now  func() time.Time
}

func NewFakeStore() *FakeStore {
	return &FakeStore{rows: map[string]models.Record{}, Now: time.Now}
}

func (f *FakeStore) filter(keep func(models.Record) bool) []*models.Session {
	sessions := []*models.Session{}
	for _, rec := range f.rows {
		if keep(rec) {
			sessions = append(sessions, models.Restore(rec))
		}
	}
	sort.Slice(sessions, func(i, j int) bool { return sessions[i].ID() < sessions[j].ID() })
	return sessions
}

func first(sessions []*models.Session) *models.Session {
	if len(sessions) == 0 {
		return nil
	}
	return sessions[0]
}

func sameDevice(rec models.Record, d models.Device) bool {
	return rec.UserID == d.UserID && rec.IP == d.IP && rec.UserAgent != nil && *rec.UserAgent == d.UserAgent
}

func (f *FakeStore) FindByID(_ context.Context, key models.Key, _ pgtx.ReadFrom) (*models.Session, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return first(f.filter(func(r models.Record) bool { return r.ID == key.ID && r.UserID == key.UserID })), nil
}

func (f *FakeStore) FindByIDForAnyUser(_ context.Context, id string, _ pgtx.ReadFrom) (*models.Session, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return first(f.filter(func(r models.Record) bool { return r.ID == id })), nil
}

func (f *FakeStore) FindByDevice(_ context.Context, d models.Device) (*models.Session, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return first(f.filter(func(r models.Record) bool { return sameDevice(r, d) })), nil
}

func (f *FakeStore) PageByDevice(_ context.Context, d models.Device, afterID string, limit int) ([]*models.Session, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	sessions := f.filter(func(r models.Record) bool { return sameDevice(r, d) && (afterID == "" || r.ID > afterID) })
	if len(sessions) > limit {
		sessions = sessions[:limit]
	}
	return sessions, nil
}

func (f *FakeStore) PageByUser(_ context.Context, userID string, page store.Page) ([]*models.Session, int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	sessions := f.filter(func(r models.Record) bool { return r.UserID == userID })
	sort.SliceStable(sessions, func(i, j int) bool { return sessions[i].LastUsed().After(sessions[j].LastUsed()) })
	total := len(sessions)
	start := min(page.Offset, total)
	end := min(start+page.Limit, total)
	return sessions[start:end], total, nil
}

func (f *FakeStore) Insert(_ context.Context, d models.Device) (*models.Session, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	now := f.Now()
	userAgent := d.UserAgent
	rec := models.Record{
		ID: uuid.NewString(), IP: d.IP, UserAgent: &userAgent, RefreshVersion: 1, AccessVersion: 1,
		LastUsed: now, CreatedAt: now, UpdatedAt: now, UserID: d.UserID,
	}
	f.rows[rec.ID] = rec
	return models.Restore(rec), nil
}

func (f *FakeStore) BumpVersions(_ context.Context, key models.Key) (*models.Session, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.rows[key.ID]
	if !ok || rec.UserID != key.UserID {
		return nil, nil //nolint:nilnil // absent row is not an error, see store.Store
	}
	rec.AccessVersion++
	rec.RefreshVersion++
	f.rows[key.ID] = rec
	return models.Restore(rec), nil
}

func (f *FakeStore) AdvanceRefreshVersion(_ context.Context, key models.Key, expected int) (*models.Session, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.rows[key.ID]
	if !ok || rec.UserID != key.UserID || rec.RefreshVersion != expected {
		return nil, nil //nolint:nilnil // a lost race is not an error, see store.Store
	}
	rec.RefreshVersion++
	rec.LastUsed = f.Now()
	f.rows[key.ID] = rec
	return models.Restore(rec), nil
}

func (f *FakeStore) deleteWhere(drop func(models.Record) bool) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	deleted := 0
	for id, rec := range f.rows {
		if drop(rec) {
			delete(f.rows, id)
			deleted++
		}
	}
	return deleted
}

func (f *FakeStore) Delete(_ context.Context, key models.Key) (int, error) {
	return f.deleteWhere(func(r models.Record) bool { return r.ID == key.ID && r.UserID == key.UserID }), nil
}

func (f *FakeStore) DeleteByUser(_ context.Context, userID string) error {
	f.deleteWhere(func(r models.Record) bool { return r.UserID == userID })
	return nil
}

func (f *FakeStore) DeleteByUserAgent(_ context.Context, userAgent string) error {
	f.deleteWhere(func(r models.Record) bool { return r.UserAgent != nil && *r.UserAgent == userAgent })
	return nil
}

func (f *FakeStore) MarkUsed(_ context.Context, id string, staleBefore time.Time) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if rec, ok := f.rows[id]; ok && rec.LastUsed.Before(staleBefore) {
		rec.LastUsed = f.Now()
		f.rows[id] = rec
	}
	return nil
}

// Count is how many sessions exist, for asserting a rejection changed nothing.
func (f *FakeStore) Count() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.rows)
}
