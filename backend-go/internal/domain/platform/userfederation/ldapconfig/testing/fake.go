// Package ldapconfigtest holds the in-memory store and the contract both stores meet.
package ldapconfigtest

import (
	"context"
	"maps"
	"slices"
	"sync"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/userfederation/ldapconfig/models"
	"github.com/infisical/api/internal/domain/platform/userfederation/ldapconfig/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type FakeStore struct {
	mu        sync.Mutex
	rows      map[uuid.UUID]*models.Record
	groupMaps []models.GroupMap
}

func NewFakeStore() *FakeStore { return &FakeStore{rows: map[uuid.UUID]*models.Record{}} }

var _ store.Store = (*FakeStore)(nil)

// Snapshot returns a function that puts the store back as it is now, for pgtx.NewInMemoryRunner.
func (s *FakeStore) Snapshot() func() {
	s.mu.Lock()
	defer s.mu.Unlock()
	rows, groupMaps := maps.Clone(s.rows), slices.Clone(s.groupMaps)
	return func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		s.rows, s.groupMaps = rows, groupMaps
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

func (s *FakeStore) FindByOrgID(_ context.Context, orgID uuid.UUID, _ pgtx.ReadFrom) (*models.Config, error) {
	return s.findWhere(func(rec *models.Record) bool { return rec.OrgID == orgID })
}

func (s *FakeStore) FindActiveByOrgID(_ context.Context, orgID uuid.UUID, _ pgtx.ReadFrom) (*models.Config, error) {
	return s.findWhere(func(rec *models.Record) bool { return rec.OrgID == orgID && rec.IsActive })
}

func (s *FakeStore) FindInOrg(_ context.Context, id, orgID uuid.UUID, _ pgtx.ReadFrom) (*models.Config, error) {
	return s.findWhere(func(rec *models.Record) bool { return rec.ID == id && rec.OrgID == orgID })
}

func (s *FakeStore) ListActiveOrgIDs(_ context.Context, orgIDs []uuid.UUID, _ pgtx.ReadFrom) ([]uuid.UUID, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	active := []uuid.UUID{}
	for _, rec := range s.rows {
		if rec.IsActive && slices.Contains(orgIDs, rec.OrgID) {
			active = append(active, rec.OrgID)
		}
	}
	return active, nil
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
	s.groupMaps = slices.DeleteFunc(slices.Clone(s.groupMaps), func(m models.GroupMap) bool { return m.LdapConfigID == id })
	return models.Restore(rec), nil
}

func (s *FakeStore) ListGroupMaps(_ context.Context, ldapConfigID uuid.UUID, _ pgtx.ReadFrom) ([]*models.GroupMap, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	found := []*models.GroupMap{}
	for _, groupMap := range s.groupMaps {
		if groupMap.LdapConfigID == ldapConfigID {
			found = append(found, &groupMap)
		}
	}
	return found, nil
}

func (s *FakeStore) CountGroupMaps(ctx context.Context, ldapConfigID uuid.UUID, from pgtx.ReadFrom) (int, error) {
	found, err := s.ListGroupMaps(ctx, ldapConfigID, from)
	return len(found), err
}

func (s *FakeStore) InsertGroupMap(_ context.Context, groupMap *models.GroupMap) (*models.GroupMap, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, existing := range s.groupMaps {
		if existing.LdapConfigID == groupMap.LdapConfigID && existing.LdapGroupCN == groupMap.LdapGroupCN && existing.GroupID == groupMap.GroupID {
			return nil, nil
		}
	}
	s.groupMaps = append(slices.Clone(s.groupMaps), *groupMap)
	saved := *groupMap
	return &saved, nil
}

func (s *FakeStore) DeleteGroupMap(_ context.Context, ldapConfigID, id uuid.UUID) (*models.GroupMap, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i, existing := range s.groupMaps {
		if existing.LdapConfigID == ldapConfigID && existing.ID == id {
			s.groupMaps = slices.Delete(slices.Clone(s.groupMaps), i, i+1)
			return &existing, nil
		}
	}
	return nil, nil
}
