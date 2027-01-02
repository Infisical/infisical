// Package inappnotificationstest provides the in-memory store and the store contract for in-app notifications.
package inappnotificationstest

import (
	"context"
	"maps"
	"sort"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/inappnotifications/models"
	"github.com/infisical/api/internal/domain/platform/inappnotifications/store"
)

// FakeStore is an in-memory store.Store.
type FakeStore struct {
	mu   sync.Mutex
	rows map[uuid.UUID]models.Record

	// FailDeleteCreatedBefore, when set, is returned by that many DeleteCreatedBefore calls.
	FailDeleteCreatedBefore      error
	FailDeleteCreatedBeforeTimes int
}

func NewFakeStore() *FakeStore { return &FakeStore{rows: map[uuid.UUID]models.Record{}} }

// All returns every stored notification, oldest first.
func (s *FakeStore) All() []*models.Notification {
	s.mu.Lock()
	defer s.mu.Unlock()
	all := make([]*models.Notification, 0, len(s.rows))
	for id := range s.rows {
		row := s.rows[id]
		all = append(all, models.Restore(row))
	}
	sort.Slice(all, func(i, j int) bool { return all[i].CreatedAt().Before(all[j].CreatedAt()) })
	return all
}

// Snapshot captures the rows and returns a function that puts them back (for pgtx.NewInMemoryRunner).
func (s *FakeStore) Snapshot() (restore func()) {
	s.mu.Lock()
	defer s.mu.Unlock()
	saved := maps.Clone(s.rows)
	return func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		s.rows = saved
	}
}

func isVisible(row *models.Record, scope store.InboxScope) bool {
	return models.Restore(*row).IsVisibleTo(scope.UserID, scope.OrgID)
}

func (s *FakeStore) Insert(_ context.Context, notifications []*models.Notification) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, n := range notifications {
		s.rows[n.ID()] = n.Record()
	}
	return nil
}

func (s *FakeStore) FindByID(_ context.Context, id uuid.UUID) (*models.Notification, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	row, ok := s.rows[id]
	if !ok {
		return nil, nil //nolint:nilnil // absent row is not an error, see store.Store
	}
	return models.Restore(row), nil
}

func (s *FakeStore) ListVisible(_ context.Context, query *store.ListQuery) ([]*models.Notification, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	listed := []*models.Notification{}
	for id := range s.rows {
		row := s.rows[id]
		if isVisible(&row, query.InboxScope) && !row.CreatedAt.Before(query.CreatedFrom) && row.CreatedAt.Before(query.CreatedBefore) {
			listed = append(listed, models.Restore(row))
		}
	}
	sort.Slice(listed, func(i, j int) bool { return listed[i].CreatedAt().After(listed[j].CreatedAt()) })
	if len(listed) > query.Limit {
		listed = listed[:query.Limit]
	}
	return listed, nil
}

func (s *FakeStore) Save(_ context.Context, notification *models.Notification) (*models.Notification, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	row, ok := s.rows[notification.ID()]
	if !ok {
		return nil, nil //nolint:nilnil // absent row is not an error, see store.Store
	}
	row.IsRead = notification.IsRead()
	s.rows[row.ID] = row
	return models.Restore(row), nil
}

func (s *FakeStore) Delete(_ context.Context, notification *models.Notification) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.rows, notification.ID())
	return nil
}

func (s *FakeStore) MarkAllVisibleAsRead(_ context.Context, scope store.InboxScope) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	for id := range s.rows {
		row := s.rows[id]
		if isVisible(&row, scope) {
			row.IsRead = true
			s.rows[id] = row
		}
	}
	return nil
}

func (s *FakeStore) DeleteVisibleRead(_ context.Context, scope store.InboxScope) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	for id := range s.rows {
		row := s.rows[id]
		if isVisible(&row, scope) && row.IsRead {
			delete(s.rows, id)
		}
	}
	return nil
}

func (s *FakeStore) DeleteCreatedBefore(_ context.Context, cutoff time.Time, limit int) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.FailDeleteCreatedBeforeTimes > 0 {
		s.FailDeleteCreatedBeforeTimes--
		return 0, s.FailDeleteCreatedBefore
	}
	expired := []models.Record{}
	for id := range s.rows {
		row := s.rows[id]
		if row.CreatedAt.Before(cutoff) {
			expired = append(expired, row)
		}
	}
	sort.Slice(expired, func(i, j int) bool { return expired[i].CreatedAt.After(expired[j].CreatedAt) })
	if len(expired) > limit {
		expired = expired[:limit]
	}
	for i := range expired {
		delete(s.rows, expired[i].ID)
	}
	return len(expired), nil
}
