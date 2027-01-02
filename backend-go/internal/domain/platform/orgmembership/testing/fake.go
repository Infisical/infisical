package orgmembershiptest

import (
	"context"
	"sync"
	"time"

	"github.com/google/uuid"

	ac "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/orgmembership/models"
)

type FakeStore struct {
	mu       sync.Mutex
	User     *models.UserView
	Link     *ac.Membership
	Policies []string
	Cleanup  bool
}

func (f *FakeStore) Snapshot() func() {
	f.mu.Lock()
	defer f.mu.Unlock()
	link := f.Link
	return func() { f.mu.Lock(); defer f.mu.Unlock(); f.Link = link }
}
func (f *FakeStore) FindUser(_ context.Context, id uuid.UUID) (*models.UserView, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.User == nil || f.User.ID != id {
		return nil, nil
	}
	out := *f.User
	return &out, nil
}
func (f *FakeStore) FindGroupLink(_ context.Context, org, group uuid.UUID) (*ac.Membership, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.Link == nil || f.Link.OrgID() != org || f.Link.Actor().ID != group {
		return nil, nil
	}
	return ac.RestoreMembership(f.Link.Record()), nil
}
func (f *FakeStore) LockGroup(context.Context, uuid.UUID) error { return nil }
func (f *FakeStore) ListApproverPolicies(context.Context, uuid.UUID, uuid.UUID) ([]string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.Policies...), nil
}
func (f *FakeStore) NeedsLegacyCleanup(context.Context, uuid.UUID, uuid.UUID) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.Cleanup, nil
}
func (f *FakeStore) DeleteGroupLink(_ context.Context, org, group, id uuid.UUID, updated time.Time) (*models.GroupLink, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.Link == nil || f.Link.ID() != id || f.Link.OrgID() != org || f.Link.Actor().ID != group {
		return nil, nil
	}
	row := f.Link.Record()
	if !row.UpdatedAt.Equal(updated) {
		return nil, nil
	}
	f.Link = nil
	return &models.GroupLink{ID: id, GroupID: group, OrgID: org, CreatedAt: row.CreatedAt, UpdatedAt: row.UpdatedAt}, nil
}
