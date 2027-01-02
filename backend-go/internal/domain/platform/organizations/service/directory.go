package service

import (
	"context"
	"time"

	"github.com/google/uuid"

	accesscontrol "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/organizations/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func (s *Service) FindOrganizationBySlug(ctx context.Context, slug string) (*models.DirectoryEntry, error) {
	return s.deps.Store.FindOrganizationBySlug(ctx, slug)
}

func (s *Service) ListOrganizations(ctx context.Context, ids []uuid.UUID, from pgtx.ReadFrom) ([]models.DirectoryEntry, error) {
	return s.deps.Store.ListOrganizations(ctx, ids, from)
}

func (s *Service) FindRootOrganization(ctx context.Context, id uuid.UUID) (*models.Organization, error) {
	return s.deps.Store.FindRootOrganization(ctx, id)
}

func (s *Service) FindRootOrganizationBySlug(ctx context.Context, slug string) (*models.Organization, error) {
	return s.deps.Store.FindRootOrganizationBySlug(ctx, slug)
}

func (s *Service) FindCreatedAt(ctx context.Context, id uuid.UUID) (*time.Time, error) {
	return s.deps.Store.FindCreatedAt(ctx, id)
}

func (s *Service) FindRootMfaSettings(ctx context.Context, id uuid.UUID) (*models.MfaSettings, error) {
	return s.deps.Store.FindRootMfaSettings(ctx, id)
}

func (s *Service) FindOrganizationSettings(ctx context.Context, id uuid.UUID) (*models.Settings, error) {
	return s.deps.Store.FindOrganizationSettings(ctx, id)
}

func (s *Service) FindAiSettings(ctx context.Context, id uuid.UUID) (*models.AiSettings, error) {
	return s.deps.Store.FindAiSettings(ctx, id)
}

func (s *Service) UpdateAiSettings(ctx context.Context, id uuid.UUID, settings models.AiSettings) (bool, error) {
	return s.deps.Store.UpdateAiSettings(ctx, id, settings)
}

func (s *Service) ListOrgNames(ctx context.Context, ids []uuid.UUID, from pgtx.ReadFrom) ([]models.OrganizationName, error) {
	return s.deps.Store.ListOrgNames(ctx, ids, from)
}

func (s *Service) ListRootOrgTrees(ctx context.Context, ids []uuid.UUID, from pgtx.ReadFrom) ([]models.OrgTree, error) {
	return s.deps.Store.ListRootOrgTrees(ctx, ids, from)
}

func (s *Service) ListOrgTreeNames(ctx context.Context, id uuid.UUID) ([]models.OrganizationName, error) {
	return s.deps.Store.ListOrgTreeNames(ctx, id)
}

func (s *Service) ListAllOrgNames(ctx context.Context) ([]models.OrganizationName, error) {
	return s.deps.Store.ListAllOrgNames(ctx)
}

func (s *Service) ListRootOrganizations(ctx context.Context, query models.RootOrganizationsQuery) (models.OrganizationPage, error) {
	return s.deps.Store.ListRootOrganizations(ctx, query)
}

func (s *Service) FindSubOrganization(ctx context.Context, rootID, id uuid.UUID) (*models.Organization, error) {
	return s.deps.Store.FindSubOrganization(ctx, rootID, id)
}

func (s *Service) FindSubOrganizationBySlug(ctx context.Context, parentID uuid.UUID, slug string) (*models.Organization, error) {
	return s.deps.Store.FindSubOrganizationBySlug(ctx, parentID, slug)
}

func (s *Service) FindSubOrganizationInRootBySlug(ctx context.Context, rootID uuid.UUID, slug string) (*models.Organization, error) {
	return s.deps.Store.FindSubOrganizationInRootBySlug(ctx, rootID, slug)
}

func (s *Service) CountSubOrganizations(ctx context.Context, rootID uuid.UUID) (int, error) {
	return s.deps.Store.CountSubOrganizations(ctx, rootID)
}

func (s *Service) RenameSubOrganization(ctx context.Context, id uuid.UUID, changes models.SubOrgRename) (*models.Organization, error) {
	return s.deps.Store.RenameSubOrganization(ctx, id, changes)
}

func (s *Service) CountBillableOrgActors(ctx context.Context, id *uuid.UUID) (models.BillableActors, error) {
	return s.deps.Store.CountBillableOrgActors(ctx, id)
}

func (s *Service) GetBillableIdentityOwnershipBreakdown(ctx context.Context, id *uuid.UUID) ([]models.IdentityOwnership, error) {
	return s.deps.Store.GetBillableIdentityOwnershipBreakdown(ctx, id)
}

func (s *Service) ListMfaEnforcingOrgs(ctx context.Context, userID uuid.UUID) ([]models.MfaSettings, error) {
	memberships, err := s.deps.Memberships.ListOrgMembershipsReaching(ctx, accesscontrol.Actor{Kind: accesscontrol.ActorUser, ID: userID})
	if err != nil {
		return nil, err
	}
	ids := make([]uuid.UUID, 0, len(memberships))
	for _, m := range memberships {
		status := ""
		if m.Status != nil {
			status = *m.Status
		}
		if accesscontrol.OrgMembershipStateOf(status, m.IsActive).AllowsSignIn() {
			ids = append(ids, m.OrgID)
		}
	}
	return s.deps.Store.ListMfaEnforcingRoots(ctx, ids)
}

func (s *Service) GetUserTokenExpiration(ctx context.Context, id uuid.UUID) (string, error) {
	expiration, err := s.deps.Store.FindUserTokenExpiration(ctx, id)
	if err != nil {
		return "", err
	}
	if expiration == nil {
		return s.deps.DefaultUserTokenExpiration, nil
	}
	return *expiration, nil
}

func (s *Service) ListSubOrganizations(ctx context.Context, query models.SubOrgQuery, accessibleTo *accesscontrol.Actor) (models.SubOrgPage, error) {
	var orgIDs []uuid.UUID
	if accessibleTo != nil {
		memberships, err := s.deps.Memberships.ListOrgMembershipsReaching(ctx, *accessibleTo)
		if err != nil {
			return models.SubOrgPage{}, err
		}
		orgIDs = make([]uuid.UUID, 0, len(memberships))
		for _, m := range memberships {
			orgIDs = append(orgIDs, m.OrgID)
		}
	}
	return s.deps.Store.ListSubOrganizations(ctx, query, orgIDs)
}
