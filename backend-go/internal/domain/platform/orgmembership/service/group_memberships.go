package service

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/organizations/orgpermission"
	"github.com/infisical/api/internal/domain/platform/orgmembership/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

func (s *Service) ListGroupMemberships(ctx context.Context, actor *auth.Identity, filter models.GroupMembershipFilter) ([]models.GroupMembership, int, error) {
	if err := s.assertCanReadGroups(ctx, actor); err != nil {
		return nil, 0, err
	}
	return s.deps.Store.ListGroupMemberships(ctx, actor.OrgID, filter)
}

func (s *Service) GetGroupMembership(ctx context.Context, actor *auth.Identity, groupID uuid.UUID) (*models.GroupMembership, error) {
	if err := s.assertCanReadGroups(ctx, actor); err != nil {
		return nil, err
	}
	membership, err := s.deps.Store.FindGroupMembership(ctx, actor.OrgID, groupID)
	if err != nil {
		return nil, err
	}
	if membership == nil {
		return nil, errutil.NotFound("Group membership not found")
	}
	return membership, nil
}

func (s *Service) assertCanReadGroups(ctx context.Context, actor *auth.Identity) error {
	permission, err := s.deps.Permissions.GetOrgPermission(ctx, actor, actor.OrgID, orgpermission.ScopeAny)
	if err != nil {
		return err
	}
	return permission.Assert(orgpermission.GroupActionRead, orgpermission.SubjectGroups, nil)
}
