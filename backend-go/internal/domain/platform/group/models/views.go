package models

import (
	"time"

	"github.com/google/uuid"
)

// AvailableGroup is a root-organization group a sub-organization has not linked yet.
type AvailableGroup struct {
	ID   uuid.UUID
	Name string
	Slug string
}

// PossibleUser is an organization user listed against one group: a member of it or a candidate.
type PossibleUser struct {
	ID            uuid.UUID
	Email         *string
	Username      string
	FirstName     *string
	LastName      *string
	IsPartOfGroup bool
	JoinedGroupAt *time.Time
}

// PossibleMachineIdentity is an organization identity listed against one group.
type PossibleMachineIdentity struct {
	ID            uuid.UUID
	Name          string
	IsPartOfGroup bool
	JoinedGroupAt *time.Time
}

// UserFilter narrows a group's user listing (FilterReturnedUsers).
type UserFilter string

const (
	UserFilterExistingMembers UserFilter = "existingMembers"
	UserFilterNonMembers      UserFilter = "nonMembers"
)

// MachineIdentityFilter narrows a group's identity listing (FilterReturnedMachineIdentities).
type MachineIdentityFilter string

const (
	MachineIdentityFilterAssigned    MachineIdentityFilter = "assignedMachineIdentities"
	MachineIdentityFilterNonAssigned MachineIdentityFilter = "nonAssignedMachineIdentities"
)

// OrgGroup is a group as one organization sees it: the group row, reached through the
// organization's membership row for it. OwnerOrgID differs from the viewing organization when a
// sub-organization linked a group its parent owns.
type OrgGroup struct {
	ID         uuid.UUID
	Name       string
	Slug       string
	OwnerOrgID uuid.UUID
	CreatedAt  time.Time
	UpdatedAt  time.Time
}

func (g OrgGroup) IsOwnedBy(orgID uuid.UUID) bool { return g.OwnerOrgID == orgID }

type GroupActor struct {
	ID       uuid.UUID
	Identity bool
}

// MemberType tells a user member from a machine identity member in a mixed listing.
type MemberType string

const (
	MemberTypeUser            MemberType = "user"
	MemberTypeMachineIdentity MemberType = "machineIdentity"
)

// Member is one row of a group's mixed member listing. The user fields are set for
// MemberTypeUser, IdentityName for MemberTypeMachineIdentity.
type Member struct {
	ID            string
	Type          MemberType
	JoinedGroupAt *time.Time
	Email         *string
	Username      string
	FirstName     *string
	LastName      *string
	IdentityName  string
}

// Project is a project of the group's organization listed against the group.
type Project struct {
	ID            string
	Name          string
	Slug          string
	Description   *string
	Type          string
	JoinedGroupAt *time.Time
}

// ProjectFilter narrows a group's project listing (FilterReturnedProjects).
type ProjectFilter string

const (
	ProjectFilterAssigned   ProjectFilter = "assignedProjects"
	ProjectFilterUnassigned ProjectFilter = "unassignedProjects"
)

// ProjectMembership is a group's membership in one project, with the roles it grants.
type ProjectMembership struct {
	ID        uuid.UUID
	ProjectID string
	Group     MembershipGroup
	Roles     []MembershipRole
	CreatedAt time.Time
	UpdatedAt time.Time
}

// MembershipGroup is the group a project membership belongs to.
type MembershipGroup struct {
	ID         uuid.UUID
	Name       string
	Slug       string
	OwnerOrgID uuid.UUID
}

// MembershipRole is one role granted by a membership. CustomRoleSlug and CustomRoleName are
// set when Role is "custom".
type MembershipRole struct {
	ID                       uuid.UUID
	Role                     string
	CustomRoleSlug           *string
	CustomRoleName           *string
	IsTemporary              bool
	TemporaryMode            *string
	TemporaryRange           *string
	TemporaryAccessStartTime *time.Time
	TemporaryAccessEndTime   *time.Time
	CreatedAt                time.Time
	UpdatedAt                time.Time
}
