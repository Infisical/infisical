// Package store reads groups and the listings shown against one group.
package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/group/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// UsersQuery pages the organization's users against one group. Username is the deprecated
// spelling of Search and is ignored when Search is set. A zero Limit means no limit.
type UsersQuery struct {
	OrgID    uuid.UUID
	GroupID  uuid.UUID
	Offset   int
	Limit    int
	Username string
	Search   string
	Filter   models.UserFilter
}

// MachineIdentitiesQuery pages the organization's identities against one group.
type MachineIdentitiesQuery struct {
	OrgID   uuid.UUID
	GroupID uuid.UUID
	Offset  int
	Limit   int
	Search  string
	Filter  models.MachineIdentityFilter
}

// MembersQuery pages the members of one group. Empty MemberTypes means both kinds.
type MembersQuery struct {
	OrgID       uuid.UUID
	GroupID     uuid.UUID
	Offset      int
	Limit       int
	Search      string
	Descending  bool
	MemberTypes []models.MemberType
}

// ProjectsQuery pages the organization's projects against one group.
type ProjectsQuery struct {
	OrgID      uuid.UUID
	GroupID    uuid.UUID
	Offset     int
	Limit      int
	Search     string
	Filter     models.ProjectFilter
	Descending bool
}

// Store is the read side of groups. Lookups return (nil, nil) when absent; every listing also
// returns the total number of rows matching the query before paging.
type Store interface {
	ProjectWrites
	// FindInOrg returns the group when the organization has a membership row for it.
	FindInOrg(ctx context.Context, orgID, groupID uuid.UUID) (*models.OrgGroup, error)
	FindOrgGroupWithRoles(ctx context.Context, orgID, groupID uuid.UUID) (*models.OrgGroup, []string, error)
	HasDirectOrgIdentity(ctx context.Context, orgID, identityID uuid.UUID) (bool, error)
	ChangesIdentityOrgAccess(ctx context.Context, groupID, identityID uuid.UUID) (bool, error)
	ListOrgLinks(ctx context.Context, groupID, ownerOrgID uuid.UUID) ([]string, error)
	ListGroupActors(ctx context.Context, groupID uuid.UUID) ([]models.GroupActor, error)
	DeleteOwnedGroup(ctx context.Context, groupID, orgID uuid.UUID) (bool, error)
	DeleteOrgGroupMemberships(ctx context.Context, groupID, orgID uuid.UUID) error
	FilterIdentitiesWithoutOrgAccess(ctx context.Context, orgID uuid.UUID, identityIDs []uuid.UUID) ([]uuid.UUID, error)
	ListAvailableGroups(ctx context.Context, orgID, rootOrgID uuid.UUID) ([]models.AvailableGroup, error)
	ListPossibleUsers(ctx context.Context, q *UsersQuery) ([]models.PossibleUser, int, error)
	ListPossibleMachineIdentities(ctx context.Context, q *MachineIdentitiesQuery) ([]models.PossibleMachineIdentity, int, error)
	ListMembers(ctx context.Context, q *MembersQuery) ([]models.Member, int, error)
	ListProjects(ctx context.Context, q *ProjectsQuery) ([]models.Project, int, error)
	// ListProjectMemberships returns the group memberships of a project that belongs to the
	// organization, ordered by group name. A membership without roles is not listed.
	ListProjectMemberships(ctx context.Context, orgID uuid.UUID, projectID string) ([]models.ProjectMembership, error)
	FindProjectMembership(ctx context.Context, orgID uuid.UUID, projectID string, groupID uuid.UUID) (*models.ProjectMembership, error)
}

type postgres struct {
	conn pgtx.Conn
}

// NewPostgres returns the Store backed by the groups, memberships and group membership tables.
func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }
