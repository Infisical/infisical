package models

import (
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

// NoAccessSlug is the built-in org and project role that grants nothing.
const NoAccessSlug = "no-access"

// temporaryModeRelative is the only mode a temporary role is stored with.
const temporaryModeRelative = "relative"

// Label is how refusal messages name the kind of actor.
func (k ActorKind) Label() string {
	switch k {
	case ActorUser:
		return "User"
	case ActorIdentity:
		return "Identity"
	case ActorGroup:
		return "Group"
	}
	return string(k)
}

// IsPrincipal reports whether the actor can make requests itself (a user or identity, not a group).
func (a Actor) IsPrincipal() bool { return a.Kind == ActorUser || a.Kind == ActorIdentity }

// Equal reports whether both name the same org, project or resource.
func (s Scope) Equal(other Scope) bool {
	if s.Kind != other.Kind || s.OrgID != other.OrgID {
		return false
	}
	switch s.Kind {
	case ScopeOrganization:
		return true
	case ScopeProject:
		return s.ProjectID == other.ProjectID
	case ScopeResource:
		return s.ProjectID == other.ProjectID && s.ResourceType == other.ResourceType && s.ResourceID == other.ResourceID
	}
	return false
}

// RoleInput is a role to assign: a built-in slug or a custom role's slug, permanent or for a time.
type RoleInput struct {
	Role                     string
	IsTemporary              bool
	TemporaryRange           string
	TemporaryAccessStartTime *time.Time
}

// CustomRoleIDs maps a custom role's slug to its id. A slug not in it is a built-in role.
type CustomRoleIDs map[string]uuid.UUID

const temporaryRoleRefusal = "Temporary role must have access start time and range"

// NewRoleAssignment assigns a role. A custom role is stored as "custom" with its id.
func NewRoleAssignment(in RoleInput, customRoleID *uuid.UUID, now time.Time) (RoleAssignment, error) {
	record := RoleAssignmentRecord{ID: uuid.New(), Role: in.Role, CreatedAt: now, UpdatedAt: now}
	if customRoleID != nil {
		record.Role = CustomSlug
		record.CustomRoleID = customRoleID
		record.CustomRoleSlug = in.Role
	}
	if in.IsTemporary {
		window, err := TemporaryWindow(in.TemporaryRange, in.TemporaryAccessStartTime, temporaryRoleRefusal)
		if err != nil {
			return RoleAssignment{}, err
		}
		record.IsTemporary = true
		record.TemporaryMode = temporaryModeRelative
		record.TemporaryRange = window.Range
		record.TemporaryAccessStartTime = &window.StartsAt
		record.TemporaryAccessEndTime = &window.EndsAt
	}
	return RestoreRoleAssignment(record), nil
}

func (r RoleAssignment) IsPermanent() bool { return !r.record.IsTemporary }

// MembershipRecord is a memberships row with its role assignments.
type MembershipRecord struct {
	ID                  uuid.UUID
	Scope               Scope
	Actor               Actor
	IsActive            bool
	Status              string
	InviteEmail         *string
	LastInvitedAt       *time.Time
	LastLoginAuthMethod *string
	LastLoginTime       *time.Time
	ProjectFavorites    []string
	CreatedAt           time.Time
	UpdatedAt           time.Time
	Roles               []RoleAssignmentRecord
}

// Membership is an actor's place in an org, a project or one resource, with the roles it holds there.
// A group's membership applies to every member of the group. It keeps only rules about the row itself;
// what a role means and who may change a membership belong to the scope's owner.
type Membership struct {
	record       MembershipRecord
	roles        []RoleAssignment
	rolesChanged bool
}

// AssertValidRoles runs before custom roles resolve; callers rely on which refusal comes first.
func AssertValidRoles(kind ActorKind, roles []RoleInput) error {
	hasPermanent := false
	for _, role := range roles {
		if !role.IsTemporary {
			hasPermanent = true
		}
	}
	if !hasPermanent {
		return errutil.BadRequest("%s must have at least one permanent role", kind.Label())
	}
	for _, role := range roles {
		if role.IsTemporary && (role.TemporaryAccessStartTime == nil || role.TemporaryRange == "") {
			return errutil.BadRequest(temporaryRoleRefusal)
		}
	}
	return nil
}

// AssertPlanAllowsRoles refuses a custom role when the plan has no RBAC. Updates call it before
// AssertValidRoles, creates after; that order picks the refusal a caller gets.
func AssertPlanAllowsRoles(kind ActorKind, roles []RoleInput, builtInRoles []string, planHasCustomRoles bool) error {
	if planHasCustomRoles {
		return nil
	}
	builtIn := make(map[string]bool, len(builtInRoles))
	for _, slug := range builtInRoles {
		builtIn[slug] = true
	}
	for _, role := range roles {
		if builtIn[role.Role] {
			continue
		}
		switch kind {
		case ActorUser:
			return errutil.BadRequest("Failed to set custom default role due to plan RBAC restriction. Upgrade plan to set custom default org membership role.")
		case ActorIdentity:
			return errutil.BadRequest("Failed to assign custom role to identity due to plan RBAC restriction. Upgrade to Infisical Enterprise to assign custom roles.")
		case ActorGroup:
			return errutil.BadRequest("Failed to assign custom role to group due to plan RBAC restriction. Upgrade to Infisical Enterprise to assign custom roles.")
		}
	}
	return nil
}

type NewMembershipInput struct {
	Scope         Scope
	Actor         Actor
	Roles         []RoleInput
	CustomRoleIDs CustomRoleIDs
	// Status and InviteEmail are for org memberships only.
	Status      string
	InviteEmail *string
	// Deactivated provisions the member inactive (SCIM creates a user the identity provider marks inactive).
	Deactivated bool
}

func NewMembership(in NewMembershipInput, now time.Time) (*Membership, error) {
	if err := AssertValidRoles(in.Actor.Kind, in.Roles); err != nil {
		return nil, err
	}
	if in.Status != "" && in.Scope.Kind != ScopeOrganization {
		return nil, errutil.BadRequest("Only an organization membership can be invited or accepted")
	}
	roles, err := assignRoles(in.Roles, in.CustomRoleIDs, now)
	if err != nil {
		return nil, err
	}
	return &Membership{
		record: MembershipRecord{
			ID: uuid.New(), Scope: in.Scope, Actor: in.Actor, IsActive: !in.Deactivated, Status: in.Status,
			InviteEmail: in.InviteEmail, CreatedAt: now, UpdatedAt: now,
		},
		roles: roles,
	}, nil
}

func assignRoles(inputs []RoleInput, customRoleIDs CustomRoleIDs, now time.Time) ([]RoleAssignment, error) {
	roles := make([]RoleAssignment, 0, len(inputs))
	for _, input := range inputs {
		var customRoleID *uuid.UUID
		if id, ok := customRoleIDs[input.Role]; ok {
			customRoleID = &id
		}
		role, err := NewRoleAssignment(input, customRoleID, now)
		if err != nil {
			return nil, err
		}
		roles = append(roles, role)
	}
	return roles, nil
}

func RestoreMembership(record MembershipRecord) *Membership {
	roles := make([]RoleAssignment, len(record.Roles))
	for i, role := range record.Roles {
		roles[i] = RestoreRoleAssignment(role)
	}
	record.Roles = nil
	return &Membership{record: record, roles: roles}
}

// Record returns the stored form, roles included.
func (m *Membership) Record() MembershipRecord {
	record := m.record
	record.Roles = make([]RoleAssignmentRecord, len(m.roles))
	for i, role := range m.roles {
		record.Roles[i] = role.Record()
	}
	return record
}

func (m *Membership) ID() uuid.UUID          { return m.record.ID }
func (m *Membership) Scope() Scope           { return m.record.Scope }
func (m *Membership) OrgID() uuid.UUID       { return m.record.Scope.OrgID }
func (m *Membership) ProjectID() string      { return m.record.Scope.ProjectID }
func (m *Membership) Actor() Actor           { return m.record.Actor }
func (m *Membership) Status() string         { return m.record.Status }
func (m *Membership) InviteEmail() *string   { return m.record.InviteEmail }
func (m *Membership) IsActive() bool         { return m.record.IsActive }
func (m *Membership) CreatedAt() time.Time   { return m.record.CreatedAt }
func (m *Membership) UpdatedAt() time.Time   { return m.record.UpdatedAt }
func (m *Membership) IsInScope(s Scope) bool { return m.record.Scope.Equal(s) }

// ViaGroupID is the group whose membership this is; ok is false for a user's or identity's own row.
func (m *Membership) ViaGroupID() (id uuid.UUID, ok bool) {
	if m.record.Actor.Kind != ActorGroup {
		return uuid.Nil, false
	}
	return m.record.Actor.ID, true
}

func (m *Membership) Roles() []RoleAssignment { return append([]RoleAssignment(nil), m.roles...) }

func (m *Membership) ActiveRoles(now time.Time) []RoleAssignment {
	var active []RoleAssignment
	for _, role := range m.roles {
		if role.IsActive(now) {
			active = append(active, role)
		}
	}
	return active
}

func (m *Membership) state() OrgMembershipState {
	return OrgMembershipStateOf(m.record.Status, m.record.IsActive)
}

func (m *Membership) IsPendingInvitation() bool { return m.state().IsPendingInvitation() }
func (m *Membership) IsAccepted() bool          { return m.state().IsAccepted() }
func (m *Membership) AllowsSignIn() bool        { return m.state().AllowsSignIn() }

// ChangeRoles replaces every role assignment.
func (m *Membership) ChangeRoles(inputs []RoleInput, customRoleIDs CustomRoleIDs, now time.Time) error {
	if err := AssertValidRoles(m.record.Actor.Kind, inputs); err != nil {
		return err
	}
	roles, err := assignRoles(inputs, customRoleIDs, now)
	if err != nil {
		return err
	}
	m.roles = roles
	m.rolesChanged = true
	return nil
}

// HasRoleChanges lets a store keep the existing role rows, and their createdAt, when only the
// membership row changed.
func (m *Membership) HasRoleChanges() bool { return m.rolesChanged }

func (m *Membership) Activate()   { m.record.IsActive = true }
func (m *Membership) Deactivate() { m.record.IsActive = false }

// Accept marks an org invitation accepted. Accepting twice changes nothing.
func (m *Membership) Accept() error {
	if m.record.Scope.Kind != ScopeOrganization {
		return errutil.BadRequest("Only an organization membership can be accepted")
	}
	m.record.Status = OrgMembershipAccepted
	return nil
}

// SetProjectFavorites pins projects. Only projects the user is a direct member of may be pinned; the
// caller filters to those.
func (m *Membership) SetProjectFavorites(projectIDs []string) error {
	if m.record.Scope.Kind != ScopeOrganization {
		return errutil.BadRequest("Only an organization membership holds project favorites")
	}
	m.record.ProjectFavorites = append([]string{}, projectIDs...)
	return nil
}

func (m *Membership) ProjectFavorites() []string {
	return append([]string{}, m.record.ProjectFavorites...)
}

// AssignsRole reports any assignment of the stored slug: temporary, expired or on an inactive
// membership included. HoldsPermanently is the check for what the membership grants now.
func (m *Membership) AssignsRole(slug string) bool {
	for _, role := range m.roles {
		if role.record.Role == slug {
			return true
		}
	}
	return false
}

// HoldsPermanently reports an active membership's permanent built-in role. A custom role with the same
// slug does not count.
func (m *Membership) HoldsPermanently(builtInSlug string) bool {
	if !m.record.IsActive {
		return false
	}
	for _, role := range m.roles {
		if role.record.CustomRoleID == nil && role.record.Role == builtInSlug && role.IsPermanent() {
			return true
		}
	}
	return false
}

// BoundedRoleSlugs are the roles the requesting actor's permission must outrank before it changes this
// member: active roles, custom ones by slug, once each. No-access grants nothing, so it is left out.
func (m *Membership) BoundedRoleSlugs(now time.Time) []string {
	return BoundedSlugsOf(m.roles, now)
}

func BoundedSlugsOf(roles []RoleAssignment, now time.Time) []string {
	seen := map[string]bool{}
	slugs := []string{}
	for _, role := range roles {
		slug := role.EffectiveSlug()
		if !role.IsActive(now) || slug == NoAccessSlug || seen[slug] {
			continue
		}
		seen[slug] = true
		slugs = append(slugs, slug)
	}
	return slugs
}

// IsFor reports whether the membership applies to the actor: its own row, or one of its groups'.
func (m *Membership) IsFor(actor Actor, groupIDs map[uuid.UUID]bool) bool {
	if groupID, viaGroup := m.ViaGroupID(); viaGroup {
		return groupIDs[groupID]
	}
	return m.record.Actor == actor
}

// Held is the membership as a grant check reads it.
func (m *Membership) Held() HeldMembership {
	record := m.Record()
	return RestoreHeldMembership(HeldMembershipRecord{
		ID: record.ID, Scope: record.Scope, Actor: record.Actor, IsActive: record.IsActive, Status: record.Status,
		Roles: record.Roles,
	})
}

// PermissionsView is what the permissions endpoints show an actor about one of its memberships.
// Expired temporary roles are left out.
type PermissionsView struct {
	ID           uuid.UUID
	ActorUserID  *uuid.UUID
	ActorGroupID *uuid.UUID
	Roles        []string
}

func (m *Membership) PermissionsView(now time.Time) PermissionsView {
	view := PermissionsView{ID: m.record.ID, Roles: []string{}}
	actorID := m.record.Actor.ID
	switch m.record.Actor.Kind {
	case ActorUser:
		view.ActorUserID = &actorID
	case ActorGroup:
		view.ActorGroupID = &actorID
	case ActorIdentity:
	}
	for _, role := range m.ActiveRoles(now) {
		view.Roles = append(view.Roles, role.record.Role)
	}
	return view
}

// ActiveOrgIDs returns the orgs the actor is active in, from its own and its groups' org memberships.
func ActiveOrgIDs(memberships []*Membership, actor Actor) map[uuid.UUID]bool {
	own := map[uuid.UUID]bool{}
	var viaGroup []uuid.UUID
	for _, membership := range memberships {
		switch {
		case membership.Actor() == actor:
			own[membership.OrgID()] = membership.IsActive()
		case membership.IsActive():
			viaGroup = append(viaGroup, membership.OrgID())
		}
	}
	return ActiveAccess(own, viaGroup)
}

// ActiveAccess decides active org access: a principal's own row wins over its groups', so a deactivated
// member stays out even through an active group. Keys are orgs for one actor, or actors for one org.
func ActiveAccess(own map[uuid.UUID]bool, activeViaGroup []uuid.UUID) map[uuid.UUID]bool {
	active := map[uuid.UUID]bool{}
	for key, isActive := range own {
		if isActive {
			active[key] = true
		}
	}
	for _, key := range activeViaGroup {
		if _, hasOwn := own[key]; !hasOwn {
			active[key] = true
		}
	}
	return active
}
