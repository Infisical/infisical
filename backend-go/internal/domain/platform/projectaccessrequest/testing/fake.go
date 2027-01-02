// Package projectaccessrequesttest holds the in-memory store and the store contract.
package projectaccessrequesttest

import (
	"context"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/projectaccessrequest/models"
	"github.com/infisical/api/internal/domain/platform/projectaccessrequest/store"
)

type key struct {
	projectID string
	userID    uuid.UUID
}

// FakeStore keeps requests in memory. Projects belong to the org given to SetProjectOrg.
type FakeStore struct {
	mu          sync.Mutex
	requests    map[key]models.Record
	order       []key
	projectOrgs map[string]uuid.UUID
}

var _ store.Store = (*FakeStore)(nil)

func NewFakeStore() *FakeStore {
	return &FakeStore{requests: map[key]models.Record{}, projectOrgs: map[string]uuid.UUID{}}
}

func (f *FakeStore) SetProjectOrg(projectID string, orgID uuid.UUID) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.projectOrgs[projectID] = orgID
}

func (f *FakeStore) UpsertPending(_ context.Context, request *models.Request) (*models.Request, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec := request.Record()
	k := key{rec.ProjectID, rec.RequesterUserID}
	if _, ok := f.requests[k]; !ok {
		f.order = append(f.order, k)
	}
	rec.CreatedAt = time.Now()
	f.requests[k] = rec
	return models.Restore(rec), nil
}

func (f *FakeStore) ListPendingInOrg(_ context.Context, requesterUserID, orgID uuid.UUID) ([]models.Pending, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	pending := []models.Pending{}
	for _, k := range f.order {
		rec := f.requests[k]
		if k.userID == requesterUserID && rec.Status == models.StatusPending && f.projectOrgs[k.projectID] == orgID {
			pending = append(pending, models.Pending{ProjectID: rec.ProjectID, CreatedAt: rec.CreatedAt})
		}
	}
	return pending, nil
}

// Requests returns every stored request, for tests asserting nothing was written.
func (f *FakeStore) Requests() []models.Record {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]models.Record, 0, len(f.order))
	for _, k := range f.order {
		out = append(out, f.requests[k])
	}
	return out
}
