package models

import (
	"time"

	"github.com/google/uuid"
)

// ActorKind is who can hold access.
type ActorKind string

const (
	ActorUser     ActorKind = "user"
	ActorIdentity ActorKind = "identity"
	ActorGroup    ActorKind = "group"
)

// Actor names a user, a machine identity or a group.
type Actor struct {
	Kind ActorKind
	ID   uuid.UUID
}

// ScopeKind is the level a membership is held at.
type ScopeKind string

const (
	ScopeOrganization ScopeKind = "organization"
	ScopeProject      ScopeKind = "project"
	ScopeResource     ScopeKind = "resource"
)

// Scope is where access is held: an org, a project in it, or one resource of a project.
type Scope struct {
	Kind         ScopeKind
	OrgID        uuid.UUID
	ProjectID    string
	ResourceType string
	ResourceID   string
}

func OrgScope(orgID uuid.UUID) Scope { return Scope{Kind: ScopeOrganization, OrgID: orgID} }

func ProjectScope(orgID uuid.UUID, projectID string) Scope {
	return Scope{Kind: ScopeProject, OrgID: orgID, ProjectID: projectID}
}

func ResourceScope(orgID uuid.UUID, projectID, resourceType, resourceID string) Scope {
	return Scope{Kind: ScopeResource, OrgID: orgID, ProjectID: projectID, ResourceType: resourceType, ResourceID: resourceID}
}

// RoleAssignmentRecord is a membership_roles row with its custom role joined in.
type RoleAssignmentRecord struct {
	ID                       uuid.UUID
	Role                     string
	CustomRoleID             *uuid.UUID
	CustomRoleSlug           string
	CustomRoleName           string
	CustomRolePermissions    []byte
	IsTemporary              bool
	TemporaryMode            string
	TemporaryRange           string
	TemporaryAccessStartTime *time.Time
	TemporaryAccessEndTime   *time.Time
	CreatedAt                time.Time
	UpdatedAt                time.Time
}

// RoleAssignment is one role held through a membership, permanently or for a time.
type RoleAssignment struct {
	record RoleAssignmentRecord
}

func RestoreRoleAssignment(record RoleAssignmentRecord) RoleAssignment {
	return RoleAssignment{record: record}
}

func (r RoleAssignment) Record() RoleAssignmentRecord { return r.record }

// EffectiveSlug is the custom role's own slug, or the built-in slug.
func (r RoleAssignment) EffectiveSlug() string {
	if r.record.CustomRoleSlug != "" {
		return r.record.CustomRoleSlug
	}
	return r.record.Role
}

func (r RoleAssignment) IsActive(now time.Time) bool {
	return RestoreTemporaryAccess(r.record.IsTemporary, r.record.TemporaryAccessEndTime).IsActive(now)
}

func (r RoleAssignment) Grant() Grant {
	return RestoreGrant(r.record.Role, r.record.CustomRolePermissions)
}

func (r RoleAssignment) IsCustom() bool { return r.Grant().IsCustom() }

func (r RoleAssignment) IsBuiltIn(slug string) bool { return r.Grant().IsBuiltIn(slug) }

// DisplayName is the built-in slug, or the custom role's name.
func (r RoleAssignment) DisplayName() string {
	switch {
	case !r.IsCustom():
		return r.record.Role
	case r.record.CustomRoleName != "":
		return r.record.CustomRoleName
	case r.record.CustomRoleSlug != "":
		return r.record.CustomRoleSlug
	}
	return "Custom"
}

// HeldMembershipRecord is a memberships row as a grant check reads it.
type HeldMembershipRecord struct {
	ID       uuid.UUID
	Scope    Scope
	Actor    Actor
	IsActive bool
	// Status is the invitation state of an org membership; empty elsewhere.
	Status string
	Roles  []RoleAssignmentRecord
}

// HeldMembership is a membership the actor holds directly or through a group, with its roles.
type HeldMembership struct {
	record HeldMembershipRecord
	roles  []RoleAssignment
}

func RestoreHeldMembership(record HeldMembershipRecord) HeldMembership {
	roles := make([]RoleAssignment, len(record.Roles))
	for i, role := range record.Roles {
		roles[i] = RestoreRoleAssignment(role)
	}
	return HeldMembership{record: record, roles: roles}
}

func (m HeldMembership) ID() uuid.UUID  { return m.record.ID }
func (m HeldMembership) Scope() Scope   { return m.record.Scope }
func (m HeldMembership) Actor() Actor   { return m.record.Actor }
func (m HeldMembership) IsActive() bool { return m.record.IsActive }
func (m HeldMembership) Status() string { return m.record.Status }
func (m HeldMembership) ViaGroup() bool { return m.record.Actor.Kind == ActorGroup }
func (m HeldMembership) Roles() []RoleAssignment {
	return append([]RoleAssignment(nil), m.roles...)
}

func (m HeldMembership) ActiveRoles(now time.Time) []RoleAssignment {
	var active []RoleAssignment
	for _, role := range m.roles {
		if role.IsActive(now) {
			active = append(active, role)
		}
	}
	return active
}

// HeldPrivilegeRecord is an org- or project-wide additional_privileges row (never a folder grant).
type HeldPrivilegeRecord struct {
	ID                     uuid.UUID
	Name                   string
	Permissions            []byte
	IsTemporary            bool
	TemporaryAccessEndTime *time.Time
}

// HeldPrivilege is extra rules an actor holds on top of its roles.
type HeldPrivilege struct {
	record HeldPrivilegeRecord
}

func RestoreHeldPrivilege(record HeldPrivilegeRecord) HeldPrivilege {
	return HeldPrivilege{record: record}
}

func (p HeldPrivilege) ID() uuid.UUID { return p.record.ID }
func (p HeldPrivilege) Name() string  { return p.record.Name }

func (p HeldPrivilege) IsActive(now time.Time) bool {
	return RestoreTemporaryAccess(p.record.IsTemporary, p.record.TemporaryAccessEndTime).IsActive(now)
}

func (p HeldPrivilege) Grant() Grant { return CustomGrant(p.record.Permissions) }

// Attribute is one key and value of an actor's metadata, read by "{{identity.metadata.*}}" templates.
type Attribute struct {
	ID    uuid.UUID
	Key   string
	Value string
}

// ActorGrants is everything one actor holds at a scope: memberships (direct and through groups) with
// their roles, privileges, and attributes. What the grants allow is up to the scope owner.
type ActorGrants struct {
	memberships []HeldMembership
	privileges  []HeldPrivilege
	attributes  []Attribute
	// actorName is a machine identity's current name, for "{{identity.username}}". Empty for a user,
	// whose username comes from the session, and at a resource scope.
	actorName string
}

func RestoreActorGrants(memberships []HeldMembership, privileges []HeldPrivilege, attributes []Attribute, actorName string) ActorGrants {
	return ActorGrants{memberships: memberships, privileges: privileges, attributes: attributes, actorName: actorName}
}

func (g ActorGrants) HasMembership() bool { return len(g.memberships) > 0 }

func (g ActorGrants) Memberships() []HeldMembership {
	return append([]HeldMembership(nil), g.memberships...)
}

func (g ActorGrants) ActorName() string { return g.actorName }

func (g ActorGrants) activeRoles(now time.Time) []RoleAssignment {
	var roles []RoleAssignment
	for _, membership := range g.memberships {
		roles = append(roles, membership.ActiveRoles(now)...)
	}
	return roles
}

// ActivePrivileges returns the privileges that apply at now.
func (g ActorGrants) ActivePrivileges(now time.Time) []HeldPrivilege {
	var active []HeldPrivilege
	for _, privilege := range g.privileges {
		if privilege.IsActive(now) {
			active = append(active, privilege)
		}
	}
	return active
}

func (g ActorGrants) activePrivilegeGrants(now time.Time) []Grant {
	var grants []Grant
	for _, privilege := range g.ActivePrivileges(now) {
		grants = append(grants, privilege.Grant())
	}
	return grants
}

// Active returns the grants that apply at now: roles first, then privileges.
func (g ActorGrants) Active(now time.Time) []Grant {
	var grants []Grant
	for _, role := range g.activeRoles(now) {
		grants = append(grants, role.Grant())
	}
	return append(grants, g.activePrivilegeGrants(now)...)
}

// DistinctActiveRoleGrants returns the active roles once per effective slug, without the slugs that
// grant nothing. It is for owners that read privileges from elsewhere.
func (g ActorGrants) DistinctActiveRoleGrants(grantsNothing []string, now time.Time) []Grant {
	seen := make(map[string]bool, len(grantsNothing))
	for _, slug := range grantsNothing {
		seen[slug] = true
	}
	var grants []Grant
	for _, role := range g.activeRoles(now) {
		slug := role.EffectiveSlug()
		if seen[slug] {
			continue
		}
		seen[slug] = true
		grants = append(grants, role.Grant())
	}
	return grants
}

// DistinctActiveGrants is what a privilege boundary compares: DistinctActiveRoleGrants, then privileges.
func (g ActorGrants) DistinctActiveGrants(grantsNothing []string, now time.Time) []Grant {
	return append(g.DistinctActiveRoleGrants(grantsNothing, now), g.activePrivilegeGrants(now)...)
}

// HasActiveRole matches a built-in slug and a custom role's own slug. Use HasActiveBuiltInRole when a
// custom role named like a built-in one must not count.
func (g ActorGrants) HasActiveRole(slug string, now time.Time) bool {
	for _, role := range g.activeRoles(now) {
		if role.EffectiveSlug() == slug {
			return true
		}
	}
	return false
}

func (g ActorGrants) HasActiveBuiltInRole(slug string, now time.Time) bool {
	for _, role := range g.activeRoles(now) {
		if role.IsBuiltIn(slug) {
			return true
		}
	}
	return false
}

// AttributeMap returns the attributes by key; a later attribute with the same key wins.
func (g ActorGrants) AttributeMap() map[string]string {
	attributes := make(map[string]string, len(g.attributes))
	for _, attribute := range g.attributes {
		attributes[attribute.Key] = attribute.Value
	}
	return attributes
}

// Merge combines grants from several scopes, such as a folder and an account in it.
func (g ActorGrants) Merge(other ActorGrants) ActorGrants {
	merged := ActorGrants{
		memberships: append(g.Memberships(), other.memberships...),
		privileges:  append(append([]HeldPrivilege(nil), g.privileges...), other.privileges...),
		attributes:  append(append([]Attribute(nil), g.attributes...), other.attributes...),
		actorName:   g.actorName,
	}
	if merged.actorName == "" {
		merged.actorName = other.actorName
	}
	return merged
}

// ActorGrantsRecord is the stored form of ActorGrants, for a cache to keep.
type ActorGrantsRecord struct {
	Memberships []HeldMembershipRecord
	Privileges  []HeldPrivilegeRecord
	Attributes  []Attribute
	ActorName   string
}

func (g ActorGrants) Record() ActorGrantsRecord {
	record := ActorGrantsRecord{Attributes: g.attributes, ActorName: g.actorName}
	for _, membership := range g.memberships {
		record.Memberships = append(record.Memberships, membership.record)
	}
	for _, privilege := range g.privileges {
		record.Privileges = append(record.Privileges, privilege.record)
	}
	return record
}

func RestoreActorGrantsRecord(record ActorGrantsRecord) ActorGrants {
	grants := ActorGrants{attributes: record.Attributes, actorName: record.ActorName}
	for _, membership := range record.Memberships {
		grants.memberships = append(grants.memberships, RestoreHeldMembership(membership))
	}
	for _, privilege := range record.Privileges {
		grants.privileges = append(grants.privileges, RestoreHeldPrivilege(privilege))
	}
	return grants
}
