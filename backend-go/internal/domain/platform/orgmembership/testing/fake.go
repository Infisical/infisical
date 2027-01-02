package orgmembershiptest

import (
	"context"
	"slices"
	"strings"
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
	// GroupMemberships holds each org's group memberships, roles included.
	GroupMemberships map[uuid.UUID][]models.GroupMembership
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

// ListGroupMemberships pages GroupMemberships by name; it applies the search, roles and paging but not the other orders.
func (f *FakeStore) ListGroupMemberships(_ context.Context, org uuid.UUID, filter models.GroupMembershipFilter) ([]models.GroupMembership, int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var matched []models.GroupMembership
	for _, m := range f.GroupMemberships[org] {
		if filter.Search != "" && !strings.Contains(strings.ToLower(m.Group.Name), strings.ToLower(filter.Search)) {
			continue
		}
		if len(filter.Roles) > 0 && !slices.ContainsFunc(m.Roles, func(r models.GroupRole) bool {
			return slices.Contains(filter.Roles, r.Role) || (r.CustomRoleSlug != nil && slices.Contains(filter.Roles, *r.CustomRoleSlug))
		}) {
			continue
		}
		matched = append(matched, m)
	}
	slices.SortStableFunc(matched, func(a, b models.GroupMembership) int {
		return strings.Compare(strings.ToLower(a.Group.Name), strings.ToLower(b.Group.Name))
	})
	if filter.Descending {
		slices.Reverse(matched)
	}
	total := len(matched)
	matched = matched[min(filter.Offset, total):]
	if filter.Limit > 0 {
		matched = matched[:min(filter.Limit, len(matched))]
	}
	return append([]models.GroupMembership{}, matched...), total, nil
}

func (f *FakeStore) FindGroupMembership(_ context.Context, org, group uuid.UUID) (*models.GroupMembership, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, m := range f.GroupMemberships[org] {
		if m.Group.ID == group {
			out := m
			return &out, nil
		}
	}
	return nil, nil
}
