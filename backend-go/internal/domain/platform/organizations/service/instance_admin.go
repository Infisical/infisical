package service

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/organizations/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// InstanceAdminAccess reads and writes organization memberships (Access Control) for the instance admin console.
type InstanceAdminAccess interface {
	HasOrgMembership(ctx context.Context, orgID, userID uuid.UUID) (bool, error)
	GrantOrgAdmin(ctx context.Context, orgID, userID uuid.UUID) (*models.Membership, error)
}

func (s *Service) ListForInstanceAdmin(ctx context.Context, q models.InstanceAdminOrganizationsQuery) (models.InstanceAdminOrganizationPage, error) {
	return s.deps.Store.ListForInstanceAdmin(ctx, q)
}

// DeleteOrganizationAsInstanceAdmin deletes any organization; the route has already checked the caller is a server admin.
func (s *Service) DeleteOrganizationAsInstanceAdmin(ctx context.Context, id uuid.UUID) (*models.View, error) {
	org, err := s.deps.Store.FindView(ctx, id, pgtx.Primary)
	if err != nil {
		return nil, err
	}
	if org == nil {
		return nil, errutil.NotFound("Organization with ID '%s' not found", id)
	}
	if s.deps.DeletionEffects == nil {
		return nil, errutil.NotImplemented("Organization deletion requires deletion cleanup").WithShownMessage()
	}
	return s.deleteOrganization(ctx, id)
}

// JoinAsInstanceAdmin makes a server admin an accepted admin of an organization they are not yet part of.
func (s *Service) JoinAsInstanceAdmin(ctx context.Context, orgID, userID uuid.UUID) (*models.Membership, error) {
	org, err := s.deps.Store.FindView(ctx, orgID, pgtx.Primary)
	if err != nil {
		return nil, err
	}
	if org == nil {
		return nil, errutil.NotFound("Could not organization with ID \"%s\"", orgID)
	}
	member, err := s.deps.AdminAccess.HasOrgMembership(ctx, orgID, userID)
	if err != nil {
		return nil, err
	}
	if member {
		return nil, errutil.BadRequest("You are already a part of the organization with ID %s", orgID)
	}
	return s.deps.AdminAccess.GrantOrgAdmin(ctx, orgID, userID)
}
