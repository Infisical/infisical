package models

import (
	"github.com/google/uuid"
	access "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
)

type Identity struct {
	ID, OrgID   uuid.UUID
	ProjectID   *string
	Name        string
	AuthMethods []string
}

type IdentityRole struct {
	access.RoleAssignmentRecord
	CustomName, CustomSlug *string
}

type IdentityMembership struct {
	Identity    Identity
	Membership  access.MembershipRecord
	ProjectName string
	Roles       []IdentityRole
}

type IdentityPage struct {
	Offset, Limit int
	Search        string
	Descending    bool
}
