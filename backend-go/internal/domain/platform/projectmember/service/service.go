// Package service implements the user membership operations of a project.
//
// Spec: backend/src/services/membership-user/membership-user-service.ts (project scope) and
// backend/src/services/convertor/convertor-service.ts (userMembershipIdToUserId).
package service

import (
	"context"
	"log/slog"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/projectmember/models"
	"github.com/infisical/api/internal/domain/platform/projectmember/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// ProjectPermission answers whether the actor may read the members of a project.
type ProjectPermission interface {
	AssertReadMembers(ctx context.Context, actor *auth.Identity, projectID string) error
}

// OrgPermission answers whether the actor may read the members of their organization.
type OrgPermission interface {
	AssertReadMembers(ctx context.Context, actor *auth.Identity) error
}

// Usernames turns what a caller typed for a user into the username stored for them.
type Usernames interface {
	Canonical(ctx context.Context, projectID, identifier string) (string, error)
}

type Deps struct {
	Usernames         Usernames
	Store             store.Store
	OrgPermission     OrgPermission
	ProjectPermission ProjectPermission
	Update            UpdateDeps
	Removal           RemovalEffects
	Invitation        InvitationEffects
	Identity          IdentityEffects
}

type Service struct {
	logger *slog.Logger
	deps   Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{logger: logger, deps: *deps}
}

// List returns the project's user memberships.
func (s *Service) List(ctx context.Context, actor *auth.Identity, projectID string) ([]models.Membership, error) {
	if err := s.deps.ProjectPermission.AssertReadMembers(ctx, actor, projectID); err != nil {
		return nil, err
	}
	return s.deps.Store.ListByProject(ctx, actor.OrgID, projectID)
}

// GetByUserID returns the user's membership in the project.
func (s *Service) GetByUserID(ctx context.Context, actor *auth.Identity, projectID string, userID uuid.UUID) (*models.Membership, error) {
	if err := s.deps.ProjectPermission.AssertReadMembers(ctx, actor, projectID); err != nil {
		return nil, err
	}
	membership, err := s.deps.Store.FindByUser(ctx, actor.OrgID, projectID, userID)
	if err != nil {
		return nil, err
	}
	if membership == nil {
		return nil, errutil.NotFound("User membership not found")
	}
	return membership, nil
}

// GetByMembershipID resolves the membership ID to its user before the permission check, as the
// TS route does, so an unknown ID is a 404 even for actors who cannot read members. The ID may
// belong to another project of the organization: the answer is then the same user's membership
// in projectID.
func (s *Service) GetByMembershipID(ctx context.Context, actor *auth.Identity, projectID, membershipID string) (*models.Membership, error) {
	userID, err := s.memberUserID(ctx, actor, membershipID)
	if err != nil {
		return nil, err
	}
	return s.GetByUserID(ctx, actor, projectID, userID)
}

func (s *Service) memberUserID(ctx context.Context, actor *auth.Identity, membershipID string) (uuid.UUID, error) {
	id, err := uuid.Parse(membershipID)
	if err != nil {
		// The route accepts any string and the TS backend fails in the database on a non-UUID.
		return uuid.Nil, errutil.DatabaseErr("Failed to query project memberships").WithErrf("membership ID %q: %w", membershipID, err)
	}
	userID, err := s.deps.Store.FindMemberUserID(ctx, actor.OrgID, id)
	if err != nil {
		return uuid.Nil, err
	}
	if userID == nil {
		return uuid.Nil, errutil.NotFound("Membership with id %s not found", membershipID)
	}
	return *userID, nil
}

// ListAvailableUsers returns the organization users who can be added to the project. It needs
// the organization's member read permission, not the project's, and checks it before looking
// the project up.
func (s *Service) ListAvailableUsers(ctx context.Context, actor *auth.Identity, projectID string) ([]models.User, error) {
	if err := s.deps.OrgPermission.AssertReadMembers(ctx, actor); err != nil {
		return nil, err
	}
	orgID, err := s.deps.Store.FindProjectOrgID(ctx, projectID)
	if err != nil {
		return nil, err
	}
	if orgID == nil || *orgID != actor.OrgID {
		return nil, errutil.NotFound("Project with ID '%s' not found", projectID)
	}
	return s.deps.Store.ListAvailableUsers(ctx, actor.OrgID, projectID)
}

// GetByUsername returns the membership of the user with that username, roles ordered by name.
//
// Spec: getProjectMembershipByUsername in
// backend/src/services/project-membership/project-membership-service.ts.
func (s *Service) GetByUsername(ctx context.Context, actor *auth.Identity, projectID, username string) (*models.Membership, error) {
	if err := s.deps.ProjectPermission.AssertReadMembers(ctx, actor, projectID); err != nil {
		return nil, err
	}
	canonical, err := s.deps.Usernames.Canonical(ctx, projectID, username)
	if err != nil {
		return nil, err
	}
	membership, err := s.deps.Store.FindByUsername(ctx, projectID, canonical)
	if err != nil {
		return nil, err
	}
	if membership == nil {
		return nil, errutil.NotFound("Project membership not found for user '%s'", username)
	}
	membership.SortRolesByName()
	return membership, nil
}
