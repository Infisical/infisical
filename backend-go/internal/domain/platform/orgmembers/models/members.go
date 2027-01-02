// Package models holds the read shapes of an organization's user members and the projects they reach.
// Membership writes are Access Control's; these are the rows the org admin screens list.
package models

import (
	"time"

	"github.com/google/uuid"
)

// StatusAccepted is what a membership created before invitations tracked a status reports.
const StatusAccepted = "accepted"

// User is the public profile of a member.
type User struct {
	ID              uuid.UUID
	Username        string
	Email           *string
	FirstName       *string
	LastName        *string
	IsEmailVerified *bool
	PublicKey       *string
	SuperAdmin      *bool
}

// Member is one org role assignment of a user member: a membership holding two roles is listed twice.
type Member struct {
	ID                  uuid.UUID
	OrgID               uuid.UUID
	Role                string
	RoleID              *uuid.UUID
	Status              *string
	InviteEmail         *string
	IsActive            bool
	LastLoginAuthMethod *string
	LastLoginTime       *time.Time
	User                User
}

// EffectiveStatus treats a membership with no recorded status as accepted.
func (m Member) EffectiveStatus() string {
	if m.Status == nil || *m.Status == "" {
		return StatusAccepted
	}
	return *m.Status
}

type MetadataEntry struct {
	ID    uuid.UUID
	Key   string
	Value string
}

// MemberDetail is a member with its custom role slug and its org metadata.
type MemberDetail struct {
	Member
	CustomRoleSlug *string
	Metadata       []MetadataEntry
}

type Environment struct {
	Name string
	Slug string
}

// Project is a project an actor reaches directly or through a group, with its live environments in order.
type Project struct {
	ID           string
	Name         string
	Slug         string
	OrgID        uuid.UUID
	Environments []Environment
}

type ProjectRole struct {
	ID                       uuid.UUID
	Role                     string
	CustomRoleID             *uuid.UUID
	CustomRoleName           *string
	CustomRoleSlug           *string
	IsTemporary              bool
	TemporaryMode            *string
	TemporaryRange           *string
	TemporaryAccessStartTime *time.Time
	TemporaryAccessEndTime   *time.Time
}

// ProjectMembership is a user's direct membership of one project.
type ProjectMembership struct {
	ID          uuid.UUID
	ProjectID   string
	ProjectName string
	ProjectType string
	User        User
	Roles       []ProjectRole
}

// ProjectMembershipQuery pages a user's project memberships, ordered by project name.
type ProjectMembershipQuery struct {
	OrgID              uuid.UUID
	UserID             uuid.UUID
	Limit              *int
	Offset             int
	Search             string
	Descending         bool
	ExcludeProjectType string
}

// Paged reports whether the query cuts a page, which is when the total is counted separately.
func (q ProjectMembershipQuery) Paged() bool { return q.Limit != nil || q.Offset > 0 }

type ProjectMembershipPage struct {
	Memberships []ProjectMembership
	TotalCount  int
}

type GroupRole struct {
	Role   string
	RoleID *uuid.UUID
}

// AccessGroup is a group through which a user reaches the organization, with its live roles.
type AccessGroup struct {
	ID    uuid.UUID
	Name  string
	Slug  string
	Roles []GroupRole
}

// GroupUserAccess is a user who reaches the organization through one or more groups.
type GroupUserAccess struct {
	User   User
	Groups []AccessGroup
}

// UserAccess is one way a user reaches the organization: its direct membership, its groups, or both.
type UserAccess struct {
	User       User
	Membership *Member
	Groups     []AccessGroup
}

type CustomRole struct {
	ID          uuid.UUID
	Name        string
	Slug        string
	Permissions []byte
	Description *string
}

// OrgGroup is one org role assignment of a group linked to the organization.
type OrgGroup struct {
	ID         uuid.UUID
	OrgID      uuid.UUID
	Name       string
	Slug       string
	CreatedAt  time.Time
	UpdatedAt  time.Time
	Role       string
	RoleID     *uuid.UUID
	CustomRole *CustomRole
}
