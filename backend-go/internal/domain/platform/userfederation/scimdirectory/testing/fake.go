// Package scimdirectorytest has an in-memory Store for service tests. It does not evaluate SCIM
// filters: a non-empty filter matches the members listed in FilterMatches.
package scimdirectorytest

import (
	"context"
	"sort"
	"sync"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/userfederation/scimdirectory/models"
	"github.com/infisical/api/internal/domain/platform/userfederation/scimdirectory/store"
)

type FakeStore struct {
	mu            sync.Mutex
	members       map[uuid.UUID][]*models.Member
	groups        map[uuid.UUID][]*models.Group
	groupMembers  map[uuid.UUID][]models.GroupMember
	FilterMatches map[string][]uuid.UUID
}

func NewFakeStore() *FakeStore {
	return &FakeStore{
		members: map[uuid.UUID][]*models.Member{}, groups: map[uuid.UUID][]*models.Group{},
		groupMembers: map[uuid.UUID][]models.GroupMember{}, FilterMatches: map[string][]uuid.UUID{},
	}
}

func (f *FakeStore) AddMember(orgID uuid.UUID, member *models.Member) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.members[orgID] = append(f.members[orgID], member)
}

func (f *FakeStore) AddGroup(orgID uuid.UUID, group *models.Group, members ...models.GroupMember) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.groups[orgID] = append(f.groups[orgID], group)
	f.groupMembers[group.ID] = members
}

func paged[T any](items []T, page store.Page) []T {
	if page.Offset > 0 {
		if page.Offset >= len(items) {
			return nil
		}
		items = items[page.Offset:]
	}
	if page.Limit > 0 && page.Limit < len(items) {
		items = items[:page.Limit]
	}
	return items
}

func (f *FakeStore) matching(q store.MemberQuery) []*models.Member {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []*models.Member
	for _, member := range f.members[q.OrgID] {
		if q.Filter != "" {
			matched := false
			for _, id := range f.FilterMatches[q.Filter] {
				matched = matched || id == member.MembershipID
			}
			if !matched {
				continue
			}
		}
		out = append(out, member)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].MembershipID.String() < out[j].MembershipID.String() })
	return out
}

func (f *FakeStore) ListMembers(_ context.Context, q store.MemberQuery, page store.Page) ([]*models.Member, error) {
	return paged(f.matching(q), page), nil
}

func (f *FakeStore) CountMembers(_ context.Context, q store.MemberQuery) (int, error) {
	return len(f.matching(q)), nil
}

func (f *FakeStore) FindMember(_ context.Context, orgID uuid.UUID, _ models.AliasType, membershipID uuid.UUID) (*models.Member, error) {
	for _, member := range f.matching(store.MemberQuery{OrgID: orgID}) {
		if member.MembershipID == membershipID {
			return member, nil
		}
	}
	return nil, nil
}

func (f *FakeStore) ownGroups(q store.GroupQuery) []*models.Group {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []*models.Group
	for _, group := range f.groups[q.OrgID] {
		if (q.Name == nil || *q.Name == group.Name) && (q.ID == nil || *q.ID == group.ID) {
			out = append(out, group)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID.String() < out[j].ID.String() })
	return out
}

func (f *FakeStore) ListGroups(_ context.Context, q store.GroupQuery, page store.Page) ([]*models.Group, error) {
	return paged(f.ownGroups(q), page), nil
}

func (f *FakeStore) CountGroups(_ context.Context, q store.GroupQuery) (int, error) {
	return len(f.ownGroups(q)), nil
}

func (f *FakeStore) FindGroup(_ context.Context, orgID, groupID uuid.UUID) (*models.Group, error) {
	found := f.ownGroups(store.GroupQuery{OrgID: orgID, ID: &groupID})
	if len(found) == 0 {
		return nil, nil
	}
	return found[0], nil
}

func (f *FakeStore) ListGroupMembersInOrg(_ context.Context, _, groupID uuid.UUID) ([]models.GroupMember, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.groupMembers[groupID], nil
}

func (f *FakeStore) ListGroupOrgMemberships(ctx context.Context, orgID, groupID uuid.UUID) ([]models.GroupMember, error) {
	return f.ListGroupMembersInOrg(ctx, orgID, groupID)
}
