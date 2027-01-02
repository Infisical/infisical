// Package models holds a user's membership in a project as the membership routes show it.
package models

import (
	"time"

	"github.com/google/uuid"
)

// Membership is a user's membership in one project, with the roles it grants.
type Membership struct {
	ID        uuid.UUID
	ProjectID string
	User      User
	Roles     []Role
	CreatedAt time.Time
}

// User is the member. Ghost users are never members as far as the API shows.
type User struct {
	ID        uuid.UUID
	Username  string
	Email     *string
	FirstName *string
	LastName  *string
}

// Role is one role granted by a membership. The CustomRole fields are set when Role is "custom".
type Role struct {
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
