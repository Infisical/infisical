// Package githuborgsynctest holds the in-memory store and the contract both stores meet.
package githuborgsynctest

import (
	"context"
	"sync"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/userfederation/githuborgsync/models"
	"github.com/infisical/api/internal/domain/platform/userfederation/githuborgsync/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type FakeStore struct {
	mu   sync.Mutex
	rows map[uuid.UUID]models.Record
}

func NewFakeStore() *FakeStore { return &FakeStore{rows: map[uuid.UUID]models.Record{}} }

var _ store.Store = (*FakeStore)(nil)

func (s *FakeStore) FindByOrgID(_ context.Context, orgID uuid.UUID, _ pgtx.ReadFrom) (*models.Config, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, rec := range s.rows {
		if rec.OrgID == orgID {
			return models.Restore(rec), nil
		}
	}
	return nil, nil
}

func (s *FakeStore) Insert(_ context.Context, config *models.Config) (*models.Config, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	rec := config.Record()
	for _, existing := range s.rows {
		if existing.OrgID == rec.OrgID {
			return nil, store.AlreadyConfigured(rec.OrgID)
		}
	}
	s.rows[rec.ID] = rec
	return models.Restore(rec), nil
}

func (s *FakeStore) SaveConfiguration(_ context.Context, config *models.Config) (*models.Config, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	next := config.Record()
	rec, ok := s.rows[next.ID]
	if !ok {
		return nil, nil
	}
	rec.GithubOrgName, rec.IsActive, rec.EncryptedGithubOrgAccessToken = next.GithubOrgName, next.IsActive, next.EncryptedGithubOrgAccessToken
	s.rows[rec.ID] = rec
	return models.Restore(rec), nil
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
