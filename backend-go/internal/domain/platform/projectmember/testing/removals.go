package projectmembertest

import (
	"context"
	"slices"

	"github.com/google/uuid"
)

func (f *FakeStore) DeleteMembers(_ context.Context, ids []uuid.UUID) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, id := range ids {
		delete(f.identityMembers, id)
	}
	f.memberships = slices.DeleteFunc(f.memberships, func(member *fakeMembership) bool { return slices.Contains(ids, member.ID) })
	return nil
}

func (f *FakeStore) AddProjectGroupUser(projectID string, userID uuid.UUID) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.projectGroupUsers[projectID] == nil {
		f.projectGroupUsers[projectID] = map[uuid.UUID]bool{}
	}
	f.projectGroupUsers[projectID][userID] = true
}

func (f *FakeStore) HasGroupProjectAccess(_ context.Context, projectID string, userID uuid.UUID) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.projectGroupUsers[projectID][userID], nil
}
