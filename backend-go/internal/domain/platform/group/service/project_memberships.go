package service

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/group/models"
	"github.com/infisical/api/internal/domain/platform/group/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// Spec: backend/src/services/membership-group/membership-group-service.ts (project scope reads)
// and backend/src/services/group-project/group-project-service.ts.

// parseGroupID runs after the permission check: the deprecated routes accept any string as the
// group ID, and the TS backend fails in the database on one that is not a UUID.
func parseGroupID(groupID string) (uuid.UUID, error) {
	id, err := uuid.Parse(groupID)
	if err != nil {
		return uuid.Nil, errutil.DatabaseErr("Failed to query groups").WithErrf("group ID %q: %w", groupID, err)
	}
	return id, nil
}

// ListProjectMemberships lists the groups that are members of the project, with their roles.
func (s *Service) ListProjectMemberships(ctx context.Context, actor *auth.Identity, projectID string) ([]models.ProjectMembership, error) {
	if err := s.deps.ProjectPermission.AssertGroups(ctx, actor, projectID, ActionRead); err != nil {
		return nil, err
	}
	return s.deps.Store.ListProjectMemberships(ctx, actor.OrgID, projectID)
}

// GetProjectMembership returns the group's membership in the project.
func (s *Service) GetProjectMembership(ctx context.Context, actor *auth.Identity, projectID, groupID string) (*models.ProjectMembership, error) {
	if err := s.deps.ProjectPermission.AssertGroups(ctx, actor, projectID, ActionRead); err != nil {
		return nil, err
	}
	id, err := parseGroupID(groupID)
	if err != nil {
		return nil, err
	}
	membership, err := s.deps.Store.FindProjectMembership(ctx, actor.OrgID, projectID, id)
	if err != nil {
		return nil, err
	}
	if membership == nil {
		return nil, errutil.NotFound("Group membership not found")
	}
	return membership, nil
}

type ListProjectGroupUsersInput struct {
	ProjectID string
	GroupID   string
	Offset    int
	Limit     int
	Username  string
	Search    string
	Filter    models.UserFilter
}

// ListProjectGroupUsers pages the users of the actor's organization against the group. The
// group is not looked up: an unknown group lists every user as a non-member.
func (s *Service) ListProjectGroupUsers(ctx context.Context, actor *auth.Identity, in *ListProjectGroupUsersInput) ([]models.PossibleUser, int, error) {
	if err := s.deps.ProjectPermission.AssertGroups(ctx, actor, in.ProjectID, ActionRead); err != nil {
		return nil, 0, err
	}
	groupID, err := parseGroupID(in.GroupID)
	if err != nil {
		return nil, 0, err
	}
	return s.deps.Store.ListPossibleUsers(ctx, &store.UsersQuery{
		OrgID: actor.OrgID, GroupID: groupID, Offset: in.Offset, Limit: in.Limit,
		Username: in.Username, Search: in.Search, Filter: in.Filter,
	})
}
