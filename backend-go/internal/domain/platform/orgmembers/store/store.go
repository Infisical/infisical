package store

import (
	"context"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/orgmembers/models"
)

// ActorKind picks whose projects ListActorProjects returns.
type ActorKind string

const (
	ActorUser     ActorKind = "user"
	ActorIdentity ActorKind = "identity"
)

// Store reads an organization's user members. Ghost users are never returned.
type Store interface {
	// ListMembers orders by first then last name.
	ListMembers(ctx context.Context, orgID uuid.UUID) ([]models.Member, error)
	// FindMember finds a user's org membership by id in any organization.
	FindMember(ctx context.Context, membershipID uuid.UUID) (*models.MemberDetail, error)
	// ListActorProjects lists live projects of the org the actor or one of its groups is a member of, by lower(name).
	ListActorProjects(ctx context.Context, kind ActorKind, actorID, orgID uuid.UUID) ([]models.Project, error)
	ListProjectMemberships(ctx context.Context, q models.ProjectMembershipQuery) (models.ProjectMembershipPage, error)
	// ListGroupUserAccess lists users reaching the org through groups, by group name, with roles live at now.
	ListGroupUserAccess(ctx context.Context, orgID uuid.UUID, now time.Time) ([]models.GroupUserAccess, error)
	ListGroups(ctx context.Context, orgID uuid.UUID) ([]models.OrgGroup, error)
	// ListAvailableUsers lists the users of a sub-organization's root organization it has no membership for;
	// a root organization has none.
	ListAvailableUsers(ctx context.Context, orgID uuid.UUID) ([]models.User, error)
}
