// Package service reads an organization's user members, their projects and their project memberships.
package service

import (
	"context"
	"log/slog"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/organizations/orgpermission"
	"github.com/infisical/api/internal/domain/platform/orgmembers/models"
	"github.com/infisical/api/internal/domain/platform/orgmembers/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type Permissions interface {
	GetOrgPermission(ctx context.Context, actor *auth.Identity, orgID uuid.UUID, scope orgpermission.ActionScope) (*orgpermission.Permission, error)
}

type Deps struct {
	Store       store.Store
	Permissions Permissions
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{logger: logger, deps: deps}
}

func (s *Service) assertReadMembers(ctx context.Context, actor *auth.Identity, orgID uuid.UUID) error {
	permission, err := s.deps.Permissions.GetOrgPermission(ctx, actor, orgID, orgpermission.ScopeAny)
	if err != nil {
		return err
	}
	return permission.Assert(orgpermission.MemberActionRead, orgpermission.SubjectMember, nil)
}

func (s *Service) ListMembers(ctx context.Context, actor *auth.Identity, orgID uuid.UUID) ([]models.Member, error) {
	if err := s.assertReadMembers(ctx, actor, orgID); err != nil {
		return nil, err
	}
	return s.deps.Store.ListMembers(ctx, orgID)
}

// findMember reads a membership id that is not a uuid as naming no membership.
func (s *Service) findMember(ctx context.Context, membershipID string) (*models.MemberDetail, error) {
	id, err := uuid.Parse(membershipID)
	if err != nil {
		return nil, nil //nolint:nilnil // absent, like a uuid that names no row
	}
	return s.deps.Store.FindMember(ctx, id)
}

func (s *Service) GetMember(ctx context.Context, actor *auth.Identity, orgID uuid.UUID, membershipID string) (*models.MemberDetail, error) {
	if err := s.assertReadMembers(ctx, actor, orgID); err != nil {
		return nil, err
	}
	member, err := s.findMember(ctx, membershipID)
	if err != nil {
		return nil, err
	}
	if member == nil || member.OrgID != orgID {
		return nil, errutil.NotFound("Organization membership with ID '%s' not found", membershipID)
	}
	return member, nil
}

// ListProjects lists the projects the actor reaches in the org; any member may list its own.
func (s *Service) ListProjects(ctx context.Context, actor *auth.Identity, orgID uuid.UUID) ([]models.Project, error) {
	if _, err := s.deps.Permissions.GetOrgPermission(ctx, actor, orgID, orgpermission.ScopeAny); err != nil {
		return nil, err
	}
	switch actor.Actor {
	case auth.ActorTypeUser:
		return s.deps.Store.ListActorProjects(ctx, store.ActorUser, actor.ActorID, orgID)
	case auth.ActorTypeIdentity:
		return s.deps.Store.ListActorProjects(ctx, store.ActorIdentity, actor.ActorID, orgID)
	default:
		return nil, errutil.BadRequest("Invalid actor type")
	}
}

// ListProjectMemberships pages the direct project memberships of the user behind an org membership.
func (s *Service) ListProjectMemberships(ctx context.Context, actor *auth.Identity, membershipID string,
	q models.ProjectMembershipQuery) (models.ProjectMembershipPage, error) {
	if err := s.assertReadMembers(ctx, actor, q.OrgID); err != nil {
		return models.ProjectMembershipPage{}, err
	}
	member, err := s.findMember(ctx, membershipID)
	if err != nil {
		return models.ProjectMembershipPage{}, err
	}
	if member == nil {
		return models.ProjectMembershipPage{}, errutil.NotFound("Organization membership with ID '%s' not found", membershipID)
	}
	if member.OrgID != q.OrgID {
		return models.ProjectMembershipPage{}, errutil.NotFound("Failed to find organization membership")
	}
	q.UserID = member.User.ID
	return s.deps.Store.ListProjectMemberships(ctx, q)
}
