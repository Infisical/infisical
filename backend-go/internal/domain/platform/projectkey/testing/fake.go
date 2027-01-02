package projectkeytest

import (
	"context"
	"slices"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/projectkey/models"
)

type FakeStore struct {
	mu      sync.Mutex
	keys    []models.Record
	orgs    map[string]uuid.UUID
	senders map[uuid.UUID]string
}

func NewFakeStore() *FakeStore {
	return &FakeStore{orgs: make(map[string]uuid.UUID), senders: make(map[uuid.UUID]string)}
}

func (s *FakeStore) SetProjectOrg(projectID string, orgID uuid.UUID) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.orgs[projectID] = orgID
}

func (s *FakeStore) SetSenderPublicKey(senderID uuid.UUID, key string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.senders[senderID] = key
}

func (s *FakeStore) Create(_ context.Context, key *models.Key) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	r := key.Record()
	r.ID = uuid.New()
	r.CreatedAt = time.Now()
	r.UpdatedAt = r.CreatedAt
	s.keys = append(s.keys, r)
	return nil
}

func (s *FakeStore) FindLatest(_ context.Context, projectID string, receiverID uuid.UUID) (*models.Key, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := len(s.keys) - 1; i >= 0; i-- {
		r := s.keys[i]
		if r.ProjectID == projectID && r.ReceiverID == receiverID.String() && r.SenderID != nil {
			r.SenderPublicKey = s.senders[*r.SenderID]
			return models.Restore(&r), nil
		}
	}
	return nil, nil //nolint:nilnil // no key for this receiver
}

func (s *FakeStore) DeleteForReceiversInOrgs(_ context.Context, receiverIDs, orgIDs []uuid.UUID) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.keys = slices.DeleteFunc(s.keys, func(record models.Record) bool {
		return slices.Contains(orgIDs, s.orgs[record.ProjectID]) &&
			slices.ContainsFunc(receiverIDs, func(id uuid.UUID) bool { return id.String() == record.ReceiverID })
	})
	return nil
}
