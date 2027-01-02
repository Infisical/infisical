package models

import (
	"time"

	"github.com/google/uuid"
)

// GroupMembershipOrder is the column an org's group memberships are sorted by.
type GroupMembershipOrder string

const (
	OrderByName GroupMembershipOrder = "name"
	OrderBySlug GroupMembershipOrder = "slug"
	OrderByRole GroupMembershipOrder = "role"
)

// GroupMembershipFilter narrows and pages an org's group memberships. Roles match a custom role's slug or a
// built-in role; Limit and Offset are ignored when zero.
type GroupMembershipFilter struct {
	Search     string
	Roles      []string
	OrderBy    GroupMembershipOrder
	Descending bool
	Limit      int
	Offset     int
}

// GroupMembership is a group's membership in an org, with the roles it grants.
type GroupMembership struct {
	ID        uuid.UUID
	Group     MembershipGroup
	Roles     []GroupRole
	CreatedAt time.Time
	UpdatedAt time.Time
}

type MembershipGroup struct {
	ID    uuid.UUID
	Name  string
	Slug  string
	OrgID *uuid.UUID
}

// GroupRole is one role a group membership grants. CustomRoleSlug and CustomRoleName are set for a custom role.
type GroupRole struct {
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
