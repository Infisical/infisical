// Package secretchangerequesttest provides an in-memory Store and the store contract.
package secretchangerequesttest

import (
	"context"
	"slices"
	"sync"

	"github.com/infisical/api/internal/domain/secretsmanager/secretchangerequest/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretchangerequest/store"
)

// Request is a change request as the fake stores it: who asked, and which users may approve it.
type Request struct {
	ID          string
	ProjectID   string
	PolicyID    string
	RequesterID string
	Status      models.Status
	ApproverIDs []string
}

type FakeStore struct {
	mu       sync.Mutex
	requests []Request
}

var _ store.Store = (*FakeStore)(nil)

func NewFakeStore() *FakeStore { return &FakeStore{} }

func (f *FakeStore) Seed(_ context.Context, r Request) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.requests = append(f.requests, r)
	return nil
}

func (f *FakeStore) Count(_ context.Context, filter models.CountFilter) (*models.Counts, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	counts := &models.Counts{}
	for _, r := range f.requests {
		if r.ProjectID != filter.ProjectID || (filter.PolicyID != nil && r.PolicyID != *filter.PolicyID) {
			continue
		}
		if u := filter.VisibleToUserID; u != nil && r.RequesterID != *u && !slices.Contains(r.ApproverIDs, *u) {
			continue
		}
		switch r.Status {
		case models.StatusOpen:
			counts.Open++
		case models.StatusClosed:
			counts.Closed++
		}
	}
	return counts, nil
}
