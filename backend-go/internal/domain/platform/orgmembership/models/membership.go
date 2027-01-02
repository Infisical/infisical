package models

import (
	"time"

	"github.com/google/uuid"
)

type GroupLink struct {
	ID        uuid.UUID
	GroupID   uuid.UUID
	OrgID     uuid.UUID
	CreatedAt time.Time
	UpdatedAt time.Time
}

type UserView struct {
	ID              uuid.UUID
	OrgID           uuid.UUID
	UserID          uuid.UUID
	Role            string
	RoleID          *uuid.UUID
	CustomRoleSlug  *string
	Status          *string
	Active          bool
	InviteEmail     *string
	LastLoginMethod *string
	LastLoginTime   *time.Time
	Username        string
	Email           *string
	FirstName       *string
	LastName        *string
	EmailVerified   *bool
	PublicKey       *string
	Metadata        []Metadata
}

type Metadata struct {
	ID    uuid.UUID
	Key   string
	Value string
}
