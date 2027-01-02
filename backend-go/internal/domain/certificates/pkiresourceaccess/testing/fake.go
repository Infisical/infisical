// Package pkiresourceaccesstest holds the in-memory store and the store contract for PKI resource access.
package pkiresourceaccesstest

import (
	"context"
	"slices"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/pkiresourceaccess/models"
	"github.com/infisical/api/internal/domain/certificates/pkiresourceaccess/store"
)

type resourceKey struct {
	projectID    string
	resourceType models.ResourceType
	id           string
}

type fakeMembership struct {
	scope     string
	orgID     uuid.UUID
	projectID string
	resource  resourceKey
	m         models.Membership
}

type fakeState struct {
	resources   map[resourceKey]string
	memberships []fakeMembership
	// groups maps a group to the users and machine identities in it.
	groups map[uuid.UUID][]uuid.UUID
}

// FakeStore is an in-memory Store. Organization and project memberships are fixtures; resource grants
// are what the store writes.
type FakeStore struct {
	mu sync.Mutex
	fakeState
	// LastAdminLocks counts LockLastAdmin calls, so tests can see the guard ran.
	LastAdminLocks int
}

var _ store.Store = (*FakeStore)(nil)

func NewFakeStore() *FakeStore {
	return &FakeStore{fakeState: fakeState{resources: map[resourceKey]string{}, groups: map[uuid.UUID][]uuid.UUID{}}}
}

// Snapshot saves the state; calling the result restores it.
func (f *FakeStore) Snapshot() func() {
	f.mu.Lock()
	defer f.mu.Unlock()
	saved := fakeState{resources: map[resourceKey]string{}, groups: map[uuid.UUID][]uuid.UUID{}}
	for k, v := range f.resources {
		saved.resources[k] = v
	}
	for k, v := range f.groups {
		saved.groups[k] = slices.Clone(v)
	}
	for _, m := range f.memberships {
		m.m.Roles = slices.Clone(m.m.Roles)
		saved.memberships = append(saved.memberships, m)
	}
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.fakeState = saved
	}
}

// AddResource adds a certificate authority, policy or profile to a project.
func (f *FakeStore) AddResource(projectID string, t models.ResourceType, name string) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	id := uuid.NewString()
	f.resources[resourceKey{projectID, t, id}] = name
	return id
}

// AddOrgMember adds an organization membership.
func (f *FakeStore) AddOrgMember(orgID uuid.UUID, kind models.MemberKind, actorID uuid.UUID, active bool) {
	f.add(fakeMembership{scope: "organization", orgID: orgID, m: models.Membership{Kind: kind, ActorID: actorID, IsActive: active}})
}

// AddProjectMember adds a project membership holding one role.
func (f *FakeStore) AddProjectMember(orgID uuid.UUID, projectID string, kind models.MemberKind, actorID uuid.UUID, role models.RoleAssignment) {
	f.add(fakeMembership{scope: "project", orgID: orgID, projectID: projectID,
		m: models.Membership{Kind: kind, ActorID: actorID, IsActive: true, Roles: []models.RoleAssignment{role}}})
}

// AddGroupMember puts a user or machine identity in a group.
func (f *FakeStore) AddGroupMember(groupID, actorID uuid.UUID) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.groups[groupID] = append(f.groups[groupID], actorID)
}

// AddResourceMember adds a grant on a resource directly, for states the API cannot reach (custom or temporary roles).
func (f *FakeStore) AddResourceMember(scope models.Scope, kind models.MemberKind, actorID uuid.UUID, active bool, roles ...models.RoleAssignment) uuid.UUID {
	m := fakeMembership{scope: "resource", orgID: scope.OrgID, projectID: scope.ProjectID,
		resource: resourceKey{scope.ProjectID, scope.ResourceType, scope.ResourceID},
		m:        models.Membership{Kind: kind, ActorID: actorID, IsActive: active, Roles: roles}}
	return f.add(m)
}

func (f *FakeStore) add(m fakeMembership) uuid.UUID {
	f.mu.Lock()
	defer f.mu.Unlock()
	m.m.ID = uuid.New()
	m.m.CreatedAt, m.m.UpdatedAt = time.Now(), time.Now()
	f.memberships = append(f.memberships, m)
	return m.m.ID
}

// Grants returns the resource's grants, for asserting state.
func (f *FakeStore) Grants(scope models.Scope) []models.Membership {
	memberships, _ := f.ListMemberships(context.Background(), scope)
	return memberships
}

func (f *FakeStore) FindResource(_ context.Context, projectID string, t models.ResourceType, id string) (*models.Resource, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	name, ok := f.resources[resourceKey{projectID, t, id}]
	if !ok {
		return nil, nil
	}
	return &models.Resource{ID: id, Name: name}, nil
}

func key(scope models.Scope) resourceKey {
	return resourceKey{scope.ProjectID, scope.ResourceType, scope.ResourceID}
}

func (f *FakeStore) inScope(scope models.Scope) []models.Membership {
	found := []models.Membership{}
	for _, m := range f.memberships {
		if m.scope == "resource" && m.resource == key(scope) {
			c := m.m
			c.Roles = slices.Clone(c.Roles)
			found = append(found, c)
		}
	}
	return found
}

func (f *FakeStore) ListMemberships(_ context.Context, scope models.Scope) ([]models.Membership, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.inScope(scope), nil
}

func (f *FakeStore) FindMembership(_ context.Context, scope models.Scope, id uuid.UUID) (*models.Membership, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, m := range f.inScope(scope) {
		if m.ID == id {
			return &m, nil
		}
	}
	return nil, nil
}

func (f *FakeStore) FindMembershipOf(_ context.Context, scope models.Scope, kind models.MemberKind, actorID uuid.UUID) (*models.Membership, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, m := range f.inScope(scope) {
		if m.Kind == kind && m.ActorID == actorID {
			return &m, nil
		}
	}
	return nil, nil
}

// heldBy reports whether a membership belongs to the actor or to one of its groups.
func (f *FakeStore) heldBy(m models.Membership, kind models.MemberKind, actorID uuid.UUID) bool {
	if m.Kind == kind && m.ActorID == actorID {
		return true
	}
	return kind != models.MemberGroup && m.Kind == models.MemberGroup && slices.Contains(f.groups[m.ActorID], actorID)
}

func (f *FakeStore) Standing(_ context.Context, orgID uuid.UUID, projectID string, kind models.MemberKind, actorID uuid.UUID, resource *models.Scope) (models.Standing, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var st models.Standing
	direct, viaGroup := (*bool)(nil), false
	for _, fm := range f.memberships {
		m := fm.m
		switch {
		case fm.scope == "organization" && fm.orgID == orgID:
			if m.Kind == kind && m.ActorID == actorID && direct == nil {
				active := m.IsActive
				direct = &active
			} else if m.IsActive && f.heldBy(m, kind, actorID) {
				viaGroup = true
			}
		case fm.scope == "project" && fm.projectID == projectID && m.IsActive && f.heldBy(m, kind, actorID):
			st.ProductRoles = append(st.ProductRoles, m.Roles...)
		case resource != nil && fm.scope == "resource" && fm.resource == key(*resource) && m.IsActive && f.heldBy(m, kind, actorID):
			st.HasResourceMembership = true
			st.ResourceRoles = append(st.ResourceRoles, m.Roles...)
		}
	}
	if direct != nil {
		st.InOrg = *direct
	} else {
		st.InOrg = viaGroup
	}
	return st, nil
}

func (f *FakeStore) MyResourceRoles(_ context.Context, projectID string, t models.ResourceType, kind models.MemberKind, actorID uuid.UUID) ([]models.ResourceRole, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var held []models.ResourceRole
	for _, fm := range f.memberships {
		if fm.scope != "resource" || fm.projectID != projectID || fm.resource.resourceType != t || !fm.m.IsActive || !f.heldBy(fm.m, kind, actorID) {
			continue
		}
		for _, r := range fm.m.Roles {
			held = append(held, models.ResourceRole{ResourceID: fm.resource.id, Role: r})
		}
	}
	return held, nil
}

func (f *FakeStore) InsertMembership(_ context.Context, scope models.Scope, kind models.MemberKind, actorID uuid.UUID, role models.Role) (*models.Membership, error) {
	f.mu.Lock()
	for _, m := range f.inScope(scope) {
		if m.Kind == kind && m.ActorID == actorID {
			f.mu.Unlock()
			return nil, store.ErrAlreadyGranted
		}
	}
	f.mu.Unlock()
	id := f.AddResourceMember(scope, kind, actorID, true, models.RoleAssignment{Role: string(role)})
	return f.FindMembership(context.Background(), scope, id)
}

func (f *FakeStore) ReplaceRole(_ context.Context, membershipID uuid.UUID, role models.Role) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	for i := range f.memberships {
		if f.memberships[i].m.ID == membershipID {
			f.memberships[i].m.Roles = []models.RoleAssignment{{Role: string(role)}}
			f.memberships[i].m.UpdatedAt = time.Now()
		}
	}
	return nil
}

func (f *FakeStore) DeleteMembership(_ context.Context, membershipID uuid.UUID) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.memberships = slices.DeleteFunc(f.memberships, func(m fakeMembership) bool { return m.m.ID == membershipID })
	return nil
}

func (f *FakeStore) LockLastAdmin(context.Context, models.Scope) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.LastAdminLocks++
	return nil
}

func (f *FakeStore) LockOrgAccess(context.Context, uuid.UUID, uuid.UUID) error { return nil }
