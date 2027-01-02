package models

import (
	"github.com/google/uuid"
)

type Member struct {
	ID                         uuid.UUID
	MembershipID               *uuid.UUID
	Name                       string
	Email, FirstName, LastName *string
}

type MemberRole struct {
	ID         *uuid.UUID
	Slug, Name string
}

type RosterEntry struct {
	Member
	IsAdmin           bool
	Roles             []MemberRole
	Direct, Inherited *Grant
}

type Roster struct {
	WithAccess, WithoutAccess []RosterEntry
	TotalCount                int
}
