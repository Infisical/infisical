// Package accesscontroltest provides in-memory Access Control stores and the contracts every store
// implementation must pass.
package accesscontroltest

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"sort"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/accesscontrol/store"
)

// RoleSeed is a role to assign when seeding a membership. CustomRoleID is set for a custom role.
type RoleSeed struct {
	Role         string
	CustomRoleID *uuid.UUID
	IsTemporary  bool
	EndsAt       *time.Time
}

// PrivilegeSeed is an additional privilege to seed. Exactly one of OrgID and ProjectID is set.
type PrivilegeSeed struct {
	Actor       models.Actor
	OrgID       *uuid.UUID
	ProjectID   string
	Permissions []byte
	IsTemporary bool
	EndsAt      *time.Time
}

// GrantFixtures creates the rows a Grants store reads. The fake keeps them in memory; the Postgres
// tests insert them.
type GrantFixtures interface {
	NewOrg() uuid.UUID
	NewProject(orgID uuid.UUID) string
	NewUser() uuid.UUID
	NewIdentity(orgID uuid.UUID, name string) uuid.UUID
	NewGroup(orgID uuid.UUID) uuid.UUID
	AddToGroup(groupID uuid.UUID, member models.Actor)
	NewCustomRole(orgID uuid.UUID, projectID, slug string, permissions []byte) uuid.UUID
	AddMembership(scope models.Scope, actor models.Actor, isActive bool, roles ...RoleSeed) uuid.UUID
	AddPrivilege(seed PrivilegeSeed) uuid.UUID
	AddAttribute(orgID uuid.UUID, actor models.Actor, key, value string) uuid.UUID
}

type fakeCustomRole struct {
	slug        string
	permissions []byte
}

type fakePrivilege struct {
	id   uuid.UUID
	seed PrivilegeSeed
}

type fakeAttribute struct {
	orgID uuid.UUID
	actor models.Actor
	attr  models.Attribute
}

// FakeGrants is an in-memory store.Grants, seeded through its GrantFixtures methods.
type FakeGrants struct {
	mu            sync.Mutex
	memberships   []models.HeldMembershipRecord
	groupMembers  map[uuid.UUID][]models.Actor
	customRoles   map[uuid.UUID]fakeCustomRole
	privileges    []fakePrivilege
	attributes    []fakeAttribute
	identityNames map[uuid.UUID]string
}

var (
	_ store.Grants  = (*FakeGrants)(nil)
	_ GrantFixtures = (*FakeGrants)(nil)
)

func NewFakeGrants() *FakeGrants {
	return &FakeGrants{
		groupMembers: map[uuid.UUID][]models.Actor{}, customRoles: map[uuid.UUID]fakeCustomRole{}, identityNames: map[uuid.UUID]string{},
	}
}

func (f *FakeGrants) NewOrg() uuid.UUID            { return uuid.New() }
func (f *FakeGrants) NewProject(uuid.UUID) string  { return uuid.NewString() }
func (f *FakeGrants) NewUser() uuid.UUID           { return uuid.New() }
func (f *FakeGrants) NewGroup(uuid.UUID) uuid.UUID { return uuid.New() }

func (f *FakeGrants) NewIdentity(_ uuid.UUID, name string) uuid.UUID {
	f.mu.Lock()
	defer f.mu.Unlock()
	id := uuid.New()
	f.identityNames[id] = name
	return id
}

func (f *FakeGrants) AddToGroup(groupID uuid.UUID, member models.Actor) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.groupMembers[groupID] = append(f.groupMembers[groupID], member)
}

func (f *FakeGrants) NewCustomRole(_ uuid.UUID, _ string, slug string, permissions []byte) uuid.UUID {
	f.mu.Lock()
	defer f.mu.Unlock()
	id := uuid.New()
	f.customRoles[id] = fakeCustomRole{slug: slug, permissions: permissions}
	return id
}

func (f *FakeGrants) AddMembership(scope models.Scope, actor models.Actor, isActive bool, roles ...RoleSeed) uuid.UUID {
	f.mu.Lock()
	defer f.mu.Unlock()
	record := models.HeldMembershipRecord{ID: uuid.New(), Scope: scope, Actor: actor, IsActive: isActive}
	for _, seed := range roles {
		role := models.RoleAssignmentRecord{
			ID: uuid.New(), Role: seed.Role, CustomRoleID: seed.CustomRoleID, IsTemporary: seed.IsTemporary, TemporaryAccessEndTime: seed.EndsAt,
		}
		if seed.CustomRoleID != nil {
			custom := f.customRoles[*seed.CustomRoleID]
			role.CustomRoleSlug, role.CustomRoleName, role.CustomRolePermissions = custom.slug, custom.slug, custom.permissions
		}
		record.Roles = append(record.Roles, role)
	}
	sort.Slice(record.Roles, func(i, j int) bool { return lessUUID(record.Roles[i].ID, record.Roles[j].ID) })
	f.memberships = append(f.memberships, record)
	return record.ID
}

func (f *FakeGrants) AddPrivilege(seed PrivilegeSeed) uuid.UUID {
	f.mu.Lock()
	defer f.mu.Unlock()
	id := uuid.New()
	f.privileges = append(f.privileges, fakePrivilege{id: id, seed: seed})
	return id
}

func (f *FakeGrants) AddAttribute(orgID uuid.UUID, actor models.Actor, key, value string) uuid.UUID {
	f.mu.Lock()
	defer f.mu.Unlock()
	id := uuid.New()
	f.attributes = append(f.attributes, fakeAttribute{orgID: orgID, actor: actor, attr: models.Attribute{ID: id, Key: key, Value: value}})
	return id
}

func lessUUID(a, b uuid.UUID) bool { return bytes.Compare(a[:], b[:]) < 0 }

func (f *FakeGrants) holds(actor models.Actor, membership *models.HeldMembershipRecord) bool {
	if membership.Actor == actor {
		return true
	}
	if membership.Actor.Kind != models.ActorGroup {
		return false
	}
	for _, member := range f.groupMembers[membership.Actor.ID] {
		if member == actor {
			return true
		}
	}
	return false
}

func (f *FakeGrants) FindActorGrants(_ context.Context, actor models.Actor, scope models.Scope) (models.ActorGrants, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.find(actor, scope), nil
}

func (f *FakeGrants) find(actor models.Actor, scope models.Scope) models.ActorGrants {
	var memberships []models.HeldMembership
	for i := range f.memberships {
		membership := &f.memberships[i]
		if membership.Scope != scope || !f.holds(actor, membership) || len(membership.Roles) == 0 {
			continue
		}
		if scope.Kind == models.ScopeResource && !membership.IsActive {
			continue
		}
		memberships = append(memberships, models.RestoreHeldMembership(*membership))
	}
	if len(memberships) == 0 {
		return models.ActorGrants{}
	}
	sort.Slice(memberships, func(i, j int) bool { return lessUUID(memberships[i].ID(), memberships[j].ID()) })
	if scope.Kind == models.ScopeResource {
		return models.RestoreActorGrants(memberships, nil, nil, "")
	}

	var privileges []models.HeldPrivilege
	for _, privilege := range f.privileges {
		seed := privilege.seed
		inScope := seed.ProjectID != "" && seed.ProjectID == scope.ProjectID
		if scope.Kind == models.ScopeOrganization {
			inScope = seed.OrgID != nil && *seed.OrgID == scope.OrgID
		}
		if seed.Actor == actor && inScope {
			privileges = append(privileges, models.RestoreHeldPrivilege(models.HeldPrivilegeRecord{
				ID: privilege.id, Name: "privilege", Permissions: seed.Permissions, IsTemporary: seed.IsTemporary, TemporaryAccessEndTime: seed.EndsAt,
			}))
		}
	}
	sort.Slice(privileges, func(i, j int) bool { return lessUUID(privileges[i].ID(), privileges[j].ID()) })

	var attributes []models.Attribute
	for _, attribute := range f.attributes {
		if attribute.actor == actor && (actor.Kind == models.ActorIdentity || attribute.orgID == scope.OrgID) {
			attributes = append(attributes, attribute.attr)
		}
	}
	sort.Slice(attributes, func(i, j int) bool { return lessUUID(attributes[i].ID, attributes[j].ID) })
	return models.RestoreActorGrants(memberships, privileges, attributes, f.identityNames[actor.ID])
}

func (f *FakeGrants) FindGrantsFingerprint(_ context.Context, actor models.Actor, orgID uuid.UUID, projectID string) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	now := time.Now()
	hash := sha256.New()
	for i := range f.memberships {
		membership := &f.memberships[i]
		scope := membership.Scope
		inProject := scope.OrgID == orgID && (scope.Kind == models.ScopeOrganization || scope.ProjectID == projectID)
		if !inProject || !f.holds(actor, membership) {
			continue
		}
		for _, role := range membership.Roles {
			fmt.Fprintf(hash, "m|%s|%v|%s|%v\n", membership.ID, membership.IsActive, role.ID, models.RestoreRoleAssignment(role).IsActive(now))
		}
	}
	for _, privilege := range f.privileges {
		if privilege.seed.Actor == actor && privilege.seed.ProjectID == projectID {
			active := models.RestoreTemporaryAccess(privilege.seed.IsTemporary, privilege.seed.EndsAt).IsActive(now)
			fmt.Fprintf(hash, "p|%s|%v\n", privilege.id, active)
		}
	}
	for _, attribute := range f.attributes {
		if attribute.actor == actor && (actor.Kind == models.ActorIdentity || attribute.orgID == orgID) {
			fmt.Fprintf(hash, "a|%s|%s|%s\n", attribute.attr.ID, attribute.attr.Key, attribute.attr.Value)
		}
	}
	fmt.Fprintf(hash, "n|%s", f.identityNames[actor.ID])
	return hex.EncodeToString(hash.Sum(nil)), nil
}
