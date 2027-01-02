package models

import (
	"time"

	"github.com/google/uuid"
)

// Member is who a project search computes membership flags for.
type Member struct {
	IsUser bool
	ID     uuid.UUID
}

// SearchSort is the column a project search orders by.
type SearchSort string

const (
	SearchSortName      SearchSort = "name"
	SearchSortCreatedAt SearchSort = "createdAt"
)

// Search filters the live projects of one organization.
type Search struct {
	OrgID      uuid.UUID
	Member     Member
	Name       string
	Type       Type
	ProjectIDs []string
	SortBy     SearchSort
	Descending bool
	Limit      int
	Offset     int
}

// SearchHit is one searched project with the member's relation to it.
type SearchHit struct {
	Project        *Project
	IsMember       bool
	IsDirectMember bool
}

// DeletedBy kinds shown on a deleted project.
const (
	DeletedByUser     = "user"
	DeletedByIdentity = "identity"
)

// DeletedByView is who deleted a project, as listings show it.
type DeletedByView struct {
	Type      string
	ID        uuid.UUID
	Email     *string
	Username  *string
	FirstName *string
	LastName  *string
	Name      string
}

// DeletedProject is a project still inside its grace period.
type DeletedProject struct {
	ID            string
	Name          string
	Type          Type
	DeleteAfter   time.Time
	SoftDeletedAt time.Time
	DeletedBy     *DeletedByView
}

// Label is what is shown of a project next to another record: an audit log, a listing.
type Label struct {
	ID    string
	Name  string
	Type  Type
	OrgID uuid.UUID
}

// OrgPage selects a page of an organization's projects by name. Limit 0 returns all of them.
type OrgPage struct {
	Search string
	Limit  int
	Offset int
}
