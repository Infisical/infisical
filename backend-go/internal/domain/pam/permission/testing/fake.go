// Package pampermissiontest holds the in-memory permission store and the contract every store must meet.
package pampermissiontest

import (
	"context"
	"sync"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/permission/models"
	"github.com/infisical/api/internal/domain/pam/permission/store"
)

type fakeMembership struct {
	orgID      uuid.UUID
	projectID  string
	holder     models.Actor
	membership models.Membership
}

// FakeStore keeps memberships in memory. It is also the Fixtures the contract seeds it with.
type FakeStore struct {
	mu           sync.Mutex
	orgMembers   map[uuid.UUID][]models.Actor
	groupMembers map[uuid.UUID][]models.Actor
	project      []fakeMembership
	resource     []fakeMembership
}

var _ store.Store = (*FakeStore)(nil)

func NewFakeStore() *FakeStore {
	return &FakeStore{orgMembers: map[uuid.UUID][]models.Actor{}, groupMembers: map[uuid.UUID][]models.Actor{}}
}

func (f *FakeStore) NewProject() (uuid.UUID, string) { return uuid.New(), uuid.NewString() }

func (f *FakeStore) NewActor(orgID uuid.UUID, kind models.ActorKind) models.Actor {
	f.mu.Lock()
	defer f.mu.Unlock()
	actor := models.Actor{Kind: kind, ID: uuid.New()}
	f.orgMembers[orgID] = append(f.orgMembers[orgID], actor)
	return actor
}

func (f *FakeStore) NewGroup(_ uuid.UUID, members ...models.Actor) models.Actor {
	f.mu.Lock()
	defer f.mu.Unlock()
	group := models.Actor{Kind: models.ActorGroup, ID: uuid.New()}
	f.groupMembers[group.ID] = members
	return group
}

func (f *FakeStore) GrantProject(orgID uuid.UUID, projectID string, holder models.Actor, roles ...models.RoleGrant) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.project = append(f.project, fakeMembership{orgID: orgID, projectID: projectID, holder: holder,
		membership: withHolder(models.Membership{ID: uuid.New(), IsActive: true, Roles: roles}, holder)})
}

func (f *FakeStore) GrantResource(orgID uuid.UUID, projectID string, holder models.Actor, resource models.Resource, isActive bool, roles ...models.RoleGrant) models.Membership {
	f.mu.Lock()
	defer f.mu.Unlock()
	m := withHolder(models.Membership{ID: uuid.New(), IsActive: isActive, ResourceType: resource.Type, ResourceID: resource.ID, Roles: roles}, holder)
	f.resource = append(f.resource, fakeMembership{orgID: orgID, projectID: projectID, holder: holder, membership: m})
	return m
}

func withHolder(m models.Membership, holder models.Actor) models.Membership {
	id := holder.ID
	switch holder.Kind {
	case models.ActorUser:
		m.ActorUserID = &id
	case models.ActorIdentity:
		m.ActorIdentityID = &id
	case models.ActorGroup:
		m.ActorGroupID = &id
	}
	return m
}

func (f *FakeStore) heldBy(holder, actor models.Actor) bool {
	if holder == actor {
		return true
	}
	if holder.Kind != models.ActorGroup {
		return false
	}
	for _, member := range f.groupMembers[holder.ID] {
		if member == actor {
			return true
		}
	}
	return false
}

func (f *FakeStore) FindProjectAccess(_ context.Context, orgID uuid.UUID, projectID string, actor models.Actor) (*models.ProjectAccess, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var access *models.ProjectAccess
	for _, p := range f.project {
		if p.orgID == orgID && p.projectID == projectID && p.membership.IsActive && f.heldBy(p.holder, actor) {
			if access == nil {
				access = &models.ProjectAccess{}
			}
			access.Roles = append(access.Roles, p.membership.Roles...)
		}
	}
	return access, nil
}

func (f *FakeStore) IsOrgMember(_ context.Context, orgID uuid.UUID, actor models.Actor) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, member := range f.orgMembers[orgID] {
		if member == actor {
			return true, nil
		}
	}
	return false, nil
}

func (f *FakeStore) ListResourceMemberships(_ context.Context, projectID string, actors []models.Actor, resources []models.Resource) ([]models.ActorMembership, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	wanted := func(m models.Membership) bool {
		if len(resources) == 0 {
			return true
		}
		for _, r := range resources {
			if r.Type == m.ResourceType && r.ID == m.ResourceID {
				return true
			}
		}
		return false
	}
	var held []models.ActorMembership
	for _, actor := range actors {
		for _, r := range f.resource {
			if r.projectID == projectID && wanted(r.membership) && f.heldBy(r.holder, actor) {
				held = append(held, models.ActorMembership{Actor: actor, Membership: r.membership})
			}
		}
	}
	return held, nil
}
