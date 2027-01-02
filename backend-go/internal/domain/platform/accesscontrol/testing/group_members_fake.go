package accesscontroltest

import (
	"context"
	"sync"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/accesscontrol/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// FakeGroupMembers is an in-memory store.GroupMembers.
type FakeGroupMembers struct {
	mu         sync.Mutex
	members    []models.GroupMember
	groupOrgs  map[uuid.UUID]uuid.UUID
	groupLinks map[uuid.UUID][]uuid.UUID
}

var _ store.GroupMembers = (*FakeGroupMembers)(nil)

func NewFakeGroupMembers() *FakeGroupMembers {
	return &FakeGroupMembers{groupOrgs: map[uuid.UUID]uuid.UUID{}, groupLinks: map[uuid.UUID][]uuid.UUID{}}
}

func (f *FakeGroupMembers) NewOrg() uuid.UUID                       { return uuid.New() }
func (f *FakeGroupMembers) NewUser() uuid.UUID                      { return uuid.New() }
func (f *FakeGroupMembers) NewIdentity(uuid.UUID, string) uuid.UUID { return uuid.New() }

func (f *FakeGroupMembers) NewGroup(orgID uuid.UUID) uuid.UUID {
	f.mu.Lock()
	defer f.mu.Unlock()
	id := uuid.New()
	f.groupOrgs[id] = orgID
	return id
}

// LinkGroupToOrg records the group's org-scope membership in another org.
func (f *FakeGroupMembers) LinkGroupToOrg(groupID, orgID uuid.UUID) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.groupLinks[groupID] = append(f.groupLinks[groupID], orgID)
}

// Snapshot returns a function that puts the store back as it is now, for pgtx.NewInMemoryRunner.
func (f *FakeGroupMembers) Snapshot() (restore func()) {
	f.mu.Lock()
	defer f.mu.Unlock()
	saved := append([]models.GroupMember(nil), f.members...)
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.members = saved
	}
}

// All returns every member row, for tests asserting state is unchanged.
func (f *FakeGroupMembers) All() []models.GroupMember {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]models.GroupMember(nil), f.members...)
}

func containsActor(actors []models.Actor, actor models.Actor) bool {
	for _, candidate := range actors {
		if candidate == actor {
			return true
		}
	}
	return false
}

func containsID(ids []uuid.UUID, id uuid.UUID) bool {
	for _, candidate := range ids {
		if candidate == id {
			return true
		}
	}
	return false
}

func (f *FakeGroupMembers) FindMembers(_ context.Context, groupID uuid.UUID, actors []models.Actor, _ pgtx.ReadFrom) ([]models.GroupMember, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var found []models.GroupMember
	for _, member := range f.members {
		if member.GroupID == groupID && containsActor(actors, member.Actor) {
			found = append(found, member)
		}
	}
	return found, nil
}

func (f *FakeGroupMembers) ListUserIDs(ctx context.Context, groupID uuid.UUID, from pgtx.ReadFrom) ([]uuid.UUID, error) {
	byGroup, err := f.ListUserIDsByGroupIDs(ctx, []uuid.UUID{groupID}, from)
	return byGroup[groupID], err
}

func (f *FakeGroupMembers) ListUserIDsByGroupIDs(_ context.Context, groupIDs []uuid.UUID, _ pgtx.ReadFrom) (map[uuid.UUID][]uuid.UUID, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	byGroup := map[uuid.UUID][]uuid.UUID{}
	for _, member := range f.members {
		if member.Actor.Kind == models.ActorUser && containsID(groupIDs, member.GroupID) {
			byGroup[member.GroupID] = append(byGroup[member.GroupID], member.Actor.ID)
		}
	}
	return byGroup, nil
}

func (f *FakeGroupMembers) FindGroupIDsOfUser(_ context.Context, userID uuid.UUID, groupIDs []uuid.UUID, _ pgtx.ReadFrom) (map[uuid.UUID]bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	found := map[uuid.UUID]bool{}
	for _, member := range f.members {
		if member.Actor == (models.Actor{Kind: models.ActorUser, ID: userID}) && containsID(groupIDs, member.GroupID) {
			found[member.GroupID] = true
		}
	}
	return found, nil
}

func (f *FakeGroupMembers) FindGroupOrgIDs(_ context.Context, groupID uuid.UUID, _ pgtx.ReadFrom) ([]uuid.UUID, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var orgIDs []uuid.UUID
	if owner, ok := f.groupOrgs[groupID]; ok {
		orgIDs = append(orgIDs, owner)
	}
	for _, linked := range f.groupLinks[groupID] {
		if !containsID(orgIDs, linked) {
			orgIDs = append(orgIDs, linked)
		}
	}
	return orgIDs, nil
}

func (f *FakeGroupMembers) Insert(_ context.Context, members []models.GroupMember) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.members = append(f.members, members...)
	return nil
}

func (f *FakeGroupMembers) remove(drop func(models.GroupMember) bool) []models.GroupMember {
	var kept, removed []models.GroupMember
	for _, member := range f.members {
		if drop(member) {
			removed = append(removed, member)
		} else {
			kept = append(kept, member)
		}
	}
	f.members = kept
	return removed
}

func (f *FakeGroupMembers) RemoveMembers(_ context.Context, groupID uuid.UUID, actors []models.Actor) ([]models.GroupMember, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.remove(func(member models.GroupMember) bool {
		return member.GroupID == groupID && containsActor(actors, member.Actor)
	}), nil
}

func (f *FakeGroupMembers) RemoveFromGroupsOwnedByOrgs(_ context.Context, actors store.OrgActors) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.remove(func(member models.GroupMember) bool {
		owner, owned := f.groupOrgs[member.GroupID]
		if !owned || !containsID(actors.OrgIDs, owner) {
			return false
		}
		if member.Actor.Kind == models.ActorUser {
			return containsID(actors.UserIDs, member.Actor.ID)
		}
		return containsID(actors.IdentityIDs, member.Actor.ID)
	})
	return nil
}
