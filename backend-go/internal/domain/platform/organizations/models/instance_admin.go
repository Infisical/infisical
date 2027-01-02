package models

import (
	"time"

	"github.com/google/uuid"
)

type InstanceAdminOrganizationsQuery struct {
	Search        string
	Offset, Limit int
}

// InstanceAdminOrganization is a root organization as the instance admin console lists it: only user
// members (ghost users excluded) and every project, whatever its type.
type InstanceAdminOrganization struct {
	View     View
	Record   InstanceAdminOrgRecord
	Members  []InstanceAdminOrgMember
	Projects []InstanceAdminOrgProject
}

type InstanceAdminOrgMember struct {
	UserID       uuid.UUID
	Email        *string
	Username     string
	FirstName    *string
	LastName     *string
	MembershipID uuid.UUID
	Status       *string
	// Role is the custom role's name when the member has one, otherwise the built-in role slug.
	Role   string
	RoleID *uuid.UUID
}

type InstanceAdminOrgProject struct {
	ID        uuid.UUID
	Name      string
	Slug      string
	CreatedAt time.Time
}

type InstanceAdminOrganizationPage struct {
	Organizations []InstanceAdminOrganization
	Total         int
}

type Membership struct {
	ID                  uuid.UUID
	Role                string
	Status              string
	InviteEmail         *string
	IsActive            bool
	LastInvitedAt       *time.Time
	LastLoginAuthMethod *string
	LastLoginTime       *time.Time
	CreatedAt           time.Time
	UpdatedAt           time.Time
}

// InstanceAdminOrgRecord is the rest of the organization row, which the admin console receives whole.
type InstanceAdminOrgRecord struct {
	CreatedByUserID                   *uuid.UUID
	OrgWideSecretValueTrackingEnabled bool
	KmsEncryptedDataKey               []byte
	GoogleSsoAuthLastUsed             *time.Time
	DefaultCertManagerProjectID       *string
	AIConnectionID                    *string
	AIModel                           *string
}
