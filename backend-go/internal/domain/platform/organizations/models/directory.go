package models

import "github.com/google/uuid"

type DirectoryEntry struct {
	ID   uuid.UUID
	Name string
	Slug string
}

type OrganizationName struct {
	ID        uuid.UUID
	Name      string
	RootOrgID *uuid.UUID
}

type OrgTree struct {
	ID     uuid.UUID
	Name   string
	OrgIDs []uuid.UUID
}

type RootOrganizationsQuery struct {
	Search string
	Limit  int
	Offset int
}

type OrganizationPage struct {
	Organizations []DirectoryEntry
	TotalCount    int
}

type MfaSettings struct {
	ID                uuid.UUID
	EnforceMfa        bool
	AllowedMfaMethods []string
	SsoMfaTrust       string
}

type Settings struct {
	ID                  uuid.UUID
	Name                string
	RootOrgID           *uuid.UUID
	McpEnabled          bool
	UserTokenExpiration *string
	EnforceMfa          bool
	AllowedMfaMethods   []string
	SsoMfaTrust         string
	RequireGatewayPools bool
}

type AiSettings struct {
	ConnectionID *uuid.UUID
	Model        *string
}

type SubOrgOrder string

const (
	SubOrgAscending  SubOrgOrder = "asc"
	SubOrgDescending SubOrgOrder = "desc"
)

type SubOrgQuery struct {
	RootOrgID uuid.UUID
	Search    string
	Order     SubOrgOrder
	Limit     *int
	Offset    int
}

func (q SubOrgQuery) PageSize() int {
	if q.Limit != nil {
		return *q.Limit
	}
	return 25
}

type SubOrgPage struct {
	SubOrgs    []*Organization
	TotalCount int
}

type SubOrgRename struct {
	Name *string
	Slug *string
}

type BillableActors struct {
	Users      int
	Identities int
}

type IdentityOwnership struct {
	OrgID     uuid.UUID
	ProjectID *string
	Count     int
}
