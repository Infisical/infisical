// Package samlconfigtest holds the in-memory store and the contract both stores meet.
package samlconfigtest

import (
	"context"
	"sync"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/userfederation/samlconfig/models"
	"github.com/infisical/api/internal/domain/platform/userfederation/samlconfig/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type FakeStore struct {
	mu   sync.Mutex
	rows map[uuid.UUID]*models.Record
}

func NewFakeStore() *FakeStore { return &FakeStore{rows: map[uuid.UUID]*models.Record{}} }

var _ store.Store = (*FakeStore)(nil)

// Snapshot returns a function that puts the store back as it is now, for pgtx.NewInMemoryRunner.
func (s *FakeStore) Snapshot() func() {
	s.mu.Lock()
	defer s.mu.Unlock()
	saved := make(map[uuid.UUID]*models.Record, len(s.rows))
	for id, rec := range s.rows {
		saved[id] = rec
	}
	return func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		s.rows = saved
	}
}

func (s *FakeStore) findWhere(match func(*models.Record) bool) (*models.Config, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, rec := range s.rows {
		if match(rec) {
			return models.Restore(rec), nil
		}
	}
	return nil, nil
}

func (s *FakeStore) FindByID(_ context.Context, id uuid.UUID, _ pgtx.ReadFrom) (*models.Config, error) {
	return s.findWhere(func(rec *models.Record) bool { return rec.ID == id })
}

func (s *FakeStore) FindByOrgID(_ context.Context, orgID uuid.UUID, _ pgtx.ReadFrom) (*models.Config, error) {
	return s.findWhere(func(rec *models.Record) bool { return rec.OrgID == orgID })
}

func (s *FakeStore) FindActiveByOrgID(_ context.Context, orgID uuid.UUID, _ pgtx.ReadFrom) (*models.Config, error) {
	return s.findWhere(func(rec *models.Record) bool { return rec.OrgID == orgID && rec.IsActive })
}

func (s *FakeStore) Insert(_ context.Context, config *models.Config) (*models.Config, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	rec := config.Record()
	for _, existing := range s.rows {
		if existing.OrgID == rec.OrgID {
			return nil, store.AlreadyExists(rec.OrgID)
		}
	}
	s.rows[rec.ID] = rec
	return models.Restore(rec), nil
}

func (s *FakeStore) SaveConfiguration(_ context.Context, config *models.Config) (*models.Config, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	next := config.Record()
	current, ok := s.rows[next.ID]
	if !ok {
		return nil, nil
	}
	if !config.IsLastUsedReset() {
		next.LastUsed = current.LastUsed
	}
	next.OrgID, next.CreatedAt, next.UpdatedAt = current.OrgID, current.CreatedAt, current.UpdatedAt
	s.rows[next.ID] = next
	return models.Restore(next), nil
}

func (s *FakeStore) SaveLastUsed(_ context.Context, config *models.Config) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if current, ok := s.rows[config.ID()]; ok {
		updated := *current
		updated.LastUsed = config.Record().LastUsed
		s.rows[config.ID()] = &updated
	}
	return nil
}

func (s *FakeStore) Delete(_ context.Context, id uuid.UUID) (*models.Config, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	rec, ok := s.rows[id]
	if !ok {
		return nil, nil
	}
	delete(s.rows, id)
	return models.Restore(rec), nil
}
