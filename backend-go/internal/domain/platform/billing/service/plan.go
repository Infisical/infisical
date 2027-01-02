package service

import (
	"context"

	"github.com/infisical/api/internal/domain/platform/billing/models"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/platform/auth"
)

// OrgPlan is the one billing read open to any member of any org in the tree: a sub-org's plan
// is its root's.
func (s *Service) OrgPlan(ctx context.Context, actor *auth.Identity, orgID string, refreshCache bool) (*licensemodels.Plan, error) {
	if err := s.deps.Permissions.AssertMember(ctx, actor, orgID); err != nil {
		return nil, err
	}
	rootOrgID := actor.RootOrgID.String()
	if refreshCache {
		if err := s.deps.Plans.RefreshPlan(ctx, rootOrgID); err != nil {
			return nil, err
		}
	}
	return s.deps.Plans.GetPlan(ctx, rootOrgID), nil
}

// RefreshEntitlements refetches the org's plan. It is not open to instance admins without
// membership, unlike the billing reads.
func (s *Service) RefreshEntitlements(ctx context.Context, actor *auth.Identity, orgID string) error {
	if err := s.deps.Permissions.AssertBilling(ctx, actor, orgID, BillingRead); err != nil {
		return err
	}
	return s.deps.Plans.RefreshPlan(ctx, orgID)
}

// Catalog is what the org can buy. It is empty when the License Server is not configured.
func (s *Service) Catalog(ctx context.Context, actor *auth.Identity, orgID string) ([]models.CatalogProductView, error) {
	if err := s.assertBillingRead(ctx, actor, orgID); err != nil {
		return nil, err
	}
	catalog, err := s.catalog(ctx, orgID)
	if err != nil {
		return nil, err
	}
	products := []models.CatalogProductView{}
	if catalog == nil {
		return products, nil
	}
	now := s.deps.Now()
	for i := range catalog.Products {
		products = append(products, catalog.Products[i].View(now))
	}
	return products, nil
}

// assertBillingRead checks the Billing read permission, except for an instance admin reading
// another org on a self-hosted instance.
func (s *Service) assertBillingRead(ctx context.Context, actor *auth.Identity, orgID string) error {
	if s.isInstanceAdminReach(actor) && orgID != actor.OrgID.String() {
		return nil
	}
	return s.deps.Permissions.AssertBilling(ctx, actor, orgID, BillingRead)
}

// isInstanceAdminReach: a self-hosted license covers every org, so its instance admins read any
// org's billing without membership. Never on cloud, where it would cross customers.
//
// TODO(port): auth — the TS rule also admits identities flagged isInstanceAdmin and refuses tokens
// narrowed to OAuth scopes; auth.Identity carries neither yet, so only super admin users qualify
// and OAuth narrowing cannot be refused here.
func (s *Service) isInstanceAdminReach(actor *auth.Identity) bool {
	return !s.deps.Config.IsCloud && actor.Actor == auth.ActorTypeUser && actor.IsSuperAdmin
}
