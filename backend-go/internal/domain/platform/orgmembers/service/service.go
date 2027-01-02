// Package service reads an organization's user members, their projects and their project memberships.
package service

import (
	"context"
	"log/slog"
	"time"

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
	Now         func() time.Time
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

// ListUserAccess lists every user reaching the org: direct members first, then users reaching it only
// through groups. Groups are listed only to an actor who may read groups.
func (s *Service) ListUserAccess(ctx context.Context, actor *auth.Identity, orgID uuid.UUID) ([]models.UserAccess, error) {
	permission, err := s.deps.Permissions.GetOrgPermission(ctx, actor, orgID, orgpermission.ScopeAny)
	if err != nil {
		return nil, err
	}
	if err := permission.Assert(orgpermission.MemberActionRead, orgpermission.SubjectMember, nil); err != nil {
		return nil, err
	}
	canReadGroups := permission.Can(orgpermission.GroupActionRead, orgpermission.SubjectGroups, nil)
	members, err := s.deps.Store.ListMembers(ctx, orgID)
	if err != nil {
		return nil, err
	}
	groupAccess, err := s.deps.Store.ListGroupUserAccess(ctx, orgID, s.deps.Now())
	if err != nil {
		return nil, err
	}
	groupsByUser := map[uuid.UUID][]models.AccessGroup{}
	for _, a := range groupAccess {
		groupsByUser[a.User.ID] = a.Groups
	}
	groupsFor := func(userID uuid.UUID) []models.AccessGroup {
		if !canReadGroups || groupsByUser[userID] == nil {
			return []models.AccessGroup{}
		}
		return groupsByUser[userID]
	}
	direct := map[uuid.UUID]bool{}
	access := make([]models.UserAccess, 0, len(members)+len(groupAccess))
	for _, m := range members {
		direct[m.User.ID] = true
		member := m
		access = append(access, models.UserAccess{User: m.User, Membership: &member, Groups: groupsFor(m.User.ID)})
	}
	for _, a := range groupAccess {
		if !direct[a.User.ID] {
			access = append(access, models.UserAccess{User: a.User, Groups: groupsFor(a.User.ID)})
		}
	}
	return access, nil
}

func (s *Service) ListGroups(ctx context.Context, actor *auth.Identity, orgID uuid.UUID) ([]models.OrgGroup, error) {
	permission, err := s.deps.Permissions.GetOrgPermission(ctx, actor, orgID, orgpermission.ScopeAny)
	if err != nil {
		return nil, err
	}
	if err := permission.Assert(orgpermission.GroupActionRead, orgpermission.SubjectGroups, nil); err != nil {
		return nil, err
	}
	return s.deps.Store.ListGroups(ctx, orgID)
}

// ListAvailableUsers lists the root-organization users the actor's sub-organization could add.
func (s *Service) ListAvailableUsers(ctx context.Context, actor *auth.Identity) ([]models.User, error) {
	if err := s.assertReadMembers(ctx, actor, actor.OrgID); err != nil {
		return nil, err
	}
	return s.deps.Store.ListAvailableUsers(ctx, actor.OrgID)
}
