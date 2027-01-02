package service

import (
	"context"

	"github.com/infisical/api/internal/domain/platform/useraccount/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// OrgTree is a root organization with the ids of itself and every sub-org under it.
type OrgTree struct {
	ID     string
	Name   string
	OrgIDs []string
}

// DeletionFacts reads the organization and membership state an account deletion depends on.
// Every read goes to the primary: the answer guards a delete, so replica lag must not hide a member.
type DeletionFacts interface {
	ListSignInOrgIDs(ctx context.Context, userID string) ([]string, error)
	ListRootOrgTrees(ctx context.Context, orgIDs []string) ([]OrgTree, error)
	HasOtherSignInUser(ctx context.Context, orgIDs []string, userID string) (bool, error)
	ListOrgsWhereLastAdmin(ctx context.Context, userID string) ([]models.AdminOrg, error)
}

func (s *Service) GetDeletionEligibility(ctx context.Context, userID string) (*models.AccountDeletion, error) {
	adminIDs, err := s.deps.Store.ListServerAdminIDs(ctx, pgtx.Primary)
	if err != nil {
		return nil, err
	}
	isOnlyServerAdmin := len(adminIDs) == 1 && adminIDs[0] == userID

	lastMemberOrgs, err := s.listOrgsWhereLastMember(ctx, userID)
	if err != nil {
		return nil, err
	}
	lastAdminOrgs, err := s.deps.Deletion.ListOrgsWhereLastAdmin(ctx, userID)
	if err != nil {
		return nil, err
	}
	return models.AssessAccountDeletion(isOnlyServerAdmin, lastMemberOrgs, lastAdminOrgs), nil
}

// listOrgsWhereLastMember returns the root orgs the user can sign in to where no other non-ghost user can,
// directly or through a group, in the org or any org under it.
func (s *Service) listOrgsWhereLastMember(ctx context.Context, userID string) ([]models.DeletionOrg, error) {
	signInOrgIDs, err := s.deps.Deletion.ListSignInOrgIDs(ctx, userID)
	if err != nil || len(signInOrgIDs) == 0 {
		return []models.DeletionOrg{}, err
	}
	trees, err := s.deps.Deletion.ListRootOrgTrees(ctx, signInOrgIDs)
	if err != nil {
		return nil, err
	}
	orgs := []models.DeletionOrg{}
	for _, tree := range trees {
		hasOther, err := s.deps.Deletion.HasOtherSignInUser(ctx, tree.OrgIDs, userID)
		if err != nil {
			return nil, err
		}
		if !hasOther {
			orgs = append(orgs, models.DeletionOrg{ID: tree.ID, Name: tree.Name})
		}
	}
	return orgs, nil
}
