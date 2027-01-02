// Package store reads an org's members and groups the way the SCIM protocol lists them. It is a
// declared cross-domain read of organizations, memberships, users, user_aliases, groups and
// user_group_membership; it writes nothing.
package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/userfederation/scimdirectory/models"
)

// MemberQuery selects an org's members. Filter is a SCIM filter string that already parsed; an
// attribute it names that members do not have is ignored.
type MemberQuery struct {
	OrgID     uuid.UUID
	AliasType models.AliasType
	Filter    string
}

// GroupQuery selects the groups an org owns, optionally one name or one id.
type GroupQuery struct {
	OrgID uuid.UUID
	Name  *string
	ID    *uuid.UUID
}

// Page is rows to skip and the most to return; zero means no bound.
type Page struct {
	Offset int
	Limit  int
}

type Store interface {
	// ListMembers returns one row per membership, ordered by membership id. When the user has
	// several aliases, the one matching the filter wins, then the newest.
	ListMembers(ctx context.Context, q MemberQuery, page Page) ([]*models.Member, error)
	CountMembers(ctx context.Context, q MemberQuery) (int, error)
	FindMember(ctx context.Context, orgID uuid.UUID, aliasType models.AliasType, membershipID uuid.UUID) (*models.Member, error)

	ListGroups(ctx context.Context, q GroupQuery, page Page) ([]*models.Group, error)
	CountGroups(ctx context.Context, q GroupQuery) (int, error)
	FindGroup(ctx context.Context, orgID, groupID uuid.UUID) (*models.Group, error)

	// ListGroupMembersInOrg returns the group's members that hold a membership in the org, when
	// the group itself has one there.
	ListGroupMembersInOrg(ctx context.Context, orgID, groupID uuid.UUID) ([]models.GroupMember, error)
	// ListGroupOrgMemberships returns the org's non-ghost user memberships that are in the group.
	ListGroupOrgMemberships(ctx context.Context, orgID, groupID uuid.UUID) ([]models.GroupMember, error)
}
