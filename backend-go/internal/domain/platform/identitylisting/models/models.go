// Package models holds the read-only shapes of the org's identity listings: an identity's memberships
// with every role they hold, as Access Control stores them, and the identity facts Machine Identities
// keeps. The listings filter, sort and page them in memory; nothing here carries a rule of its own.
package models

import (
	"time"

	"github.com/google/uuid"
)

type Scope string

const (
	ScopeOrganization Scope = "organization"
	ScopeProject      Scope = "project"
)

// Role is one role a membership holds. The custom role fields are nil for a built-in role.
type Role struct {
	ID                       uuid.UUID
	Role                     string
	CustomRoleID             *uuid.UUID
	CustomRoleSlug           *string
	CustomRoleName           *string
	CustomRoleDescription    *string
	CustomRolePermissions    []byte
	IsTemporary              bool
	TemporaryMode            *string
	TemporaryRange           *string
	TemporaryAccessStartTime *time.Time
	TemporaryAccessEndTime   *time.Time
	CreatedAt, UpdatedAt     time.Time
}

// Membership is an identity's row at the org or at one of its projects, with its roles in assignment order.
type Membership struct {
	ID                  uuid.UUID
	Scope               Scope
	OrgID               uuid.UUID
	ProjectID           *string
	IdentityID          uuid.UUID
	LastLoginAuthMethod *string
	LastLoginTime       *time.Time
	CreatedAt           time.Time
	UpdatedAt           time.Time
	Roles               []Role
}

// ScopeQuery picks an org's identity memberships: its org rows when IncludeOrg, and the rows of every
// project (AllProjects) or of ProjectIDs. IdentityID narrows them to one identity.
type ScopeQuery struct {
	OrgID       uuid.UUID
	IncludeOrg  bool
	AllProjects bool
	ProjectIDs  []string
	IdentityID  *uuid.UUID
}

// Login is the last login stamped on an identity's org row.
type Login struct {
	IdentityID, OrgID uuid.UUID
	Time              time.Time
	AuthMethod        *string
}

// Identity is what the listings show of a machine identity. ProjectID is set for a project-owned one.
type Identity struct {
	ID, OrgID       uuid.UUID
	Name            string
	ProjectID       *string
	Disabled        bool
	DeleteProtected bool
}

type Metadata struct{ ID, Key, Value string }
