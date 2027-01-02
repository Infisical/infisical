// Package service holds the group rules: who may list a group's users, machine identities,
// members and projects, and which groups a sub-organization can still link.
// Spec: backend/src/ee/services/group/group-service.ts.
package service

import (
	"context"
	"log/slog"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/group/models"
	"github.com/infisical/api/internal/domain/platform/group/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// Action is a permission action on the Groups subject, of the organization
// (OrgPermissionGroupActions) or of a project (ProjectPermissionGroupActions).
type Action string

const ActionRead Action = "read"

// OrgPermission is what this service needs from the organization permission engine.
type OrgPermission interface {
	// AssertGroups returns a Forbidden error unless actor may perform action on the
	// organization's groups.
	AssertGroups(ctx context.Context, actor *auth.Identity, action Action) error
}

// ProjectPermission is what this service needs from the project permission engine.
type ProjectPermission interface {
	// AssertGroups returns NotFound when the project is not visible to the actor, and Forbidden
	// unless actor may perform action on the project's groups.
	AssertGroups(ctx context.Context, actor *auth.Identity, projectID string, action Action) error
}

type Deps struct {
	Store             store.Store
	OrgPermission     OrgPermission
	ProjectPermission ProjectPermission
	IdentityWrite     IdentityWriteDeps
	GroupDelete       GroupDeleteDeps
	ProjectWrite      ProjectWriteDeps
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{logger: logger.With(slog.String("service", "group")), deps: deps}
}

// readableGroup checks the read permission, then loads the group as the actor's organization
// sees it. The permission check comes first, so an actor without it gets 403 for any group ID.
func (s *Service) readableGroup(ctx context.Context, actor *auth.Identity, groupID uuid.UUID) (*models.OrgGroup, error) {
	if err := s.deps.OrgPermission.AssertGroups(ctx, actor, ActionRead); err != nil {
		return nil, err
	}
	group, err := s.deps.Store.FindInOrg(ctx, actor.OrgID, groupID)
	if err != nil {
		return nil, err
	}
	if group == nil {
		return nil, errutil.NotFound("Failed to find group with ID %s", groupID)
	}
	return group, nil
}

type ListUsersInput struct {
	GroupID  uuid.UUID
	Offset   int
	Limit    int
	Username string
	Search   string
	Filter   models.UserFilter
}

// ListUsers pages the users of the organization that owns the group, marking its members.
func (s *Service) ListUsers(ctx context.Context, actor *auth.Identity, in *ListUsersInput) ([]models.PossibleUser, int, error) {
	group, err := s.readableGroup(ctx, actor, in.GroupID)
	if err != nil {
		return nil, 0, err
	}
	return s.deps.Store.ListPossibleUsers(ctx, &store.UsersQuery{
		OrgID: group.OwnerOrgID, GroupID: group.ID, Offset: in.Offset, Limit: in.Limit,
		Username: in.Username, Search: in.Search, Filter: in.Filter,
	})
}

type ListMachineIdentitiesInput struct {
	GroupID uuid.UUID
	Offset  int
	Limit   int
	Search  string
	Filter  models.MachineIdentityFilter
}

// ListMachineIdentities pages the identities of the organization that owns the group.
func (s *Service) ListMachineIdentities(ctx context.Context, actor *auth.Identity, in *ListMachineIdentitiesInput) ([]models.PossibleMachineIdentity, int, error) {
	group, err := s.readableGroup(ctx, actor, in.GroupID)
	if err != nil {
		return nil, 0, err
	}
	return s.deps.Store.ListPossibleMachineIdentities(ctx, &store.MachineIdentitiesQuery{
		OrgID: group.OwnerOrgID, GroupID: group.ID, Offset: in.Offset, Limit: in.Limit, Search: in.Search, Filter: in.Filter,
	})
}

type ListMembersInput struct {
	GroupID     uuid.UUID
	Offset      int
	Limit       int
	Search      string
	Descending  bool
	MemberTypes []models.MemberType
}

// ListMembers pages the group's users and machine identities together, ordered by name.
func (s *Service) ListMembers(ctx context.Context, actor *auth.Identity, in *ListMembersInput) ([]models.Member, int, error) {
	group, err := s.readableGroup(ctx, actor, in.GroupID)
	if err != nil {
		return nil, 0, err
	}
	return s.deps.Store.ListMembers(ctx, &store.MembersQuery{
		OrgID: group.OwnerOrgID, GroupID: group.ID, Offset: in.Offset, Limit: in.Limit,
		Search: in.Search, Descending: in.Descending, MemberTypes: in.MemberTypes,
	})
}

type ListProjectsInput struct {
	GroupID    uuid.UUID
	Offset     int
	Limit      int
	Search     string
	Filter     models.ProjectFilter
	Descending bool
}

// ListProjects pages the projects of the actor's organization, which for a linked group is the
// sub-organization and not the group's owner.
func (s *Service) ListProjects(ctx context.Context, actor *auth.Identity, in *ListProjectsInput) ([]models.Project, int, error) {
	group, err := s.readableGroup(ctx, actor, in.GroupID)
	if err != nil {
		return nil, 0, err
	}
	return s.deps.Store.ListProjects(ctx, &store.ProjectsQuery{
		OrgID: actor.OrgID, GroupID: group.ID, Offset: in.Offset, Limit: in.Limit,
		Search: in.Search, Filter: in.Filter, Descending: in.Descending,
	})
}

// ListAvailable lists the root organization's groups the actor's sub-organization has not linked.
func (s *Service) ListAvailable(ctx context.Context, actor *auth.Identity) ([]models.AvailableGroup, error) {
	if err := s.deps.OrgPermission.AssertGroups(ctx, actor, ActionRead); err != nil {
		return nil, err
	}
	return s.deps.Store.ListAvailableGroups(ctx, actor.OrgID, actor.RootOrgID)
}
