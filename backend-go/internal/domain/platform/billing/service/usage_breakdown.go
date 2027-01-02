package service

import (
	"context"
	"strings"

	"github.com/infisical/api/internal/domain/platform/billing/models"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// UsageBreakdown says where a billed count comes from, by org and project. On self-hosted the
// meters count the whole database, so instanceWide lists every org; a tree's roster would leave
// the parts short of the billed figure.
func (s *Service) UsageBreakdown(ctx context.Context, actor *auth.Identity, orgID, dimensionKey string, instanceWide bool) (*models.UsageBreakdown, error) {
	if err := s.assertBillingRead(ctx, actor, orgID); err != nil {
		return nil, err
	}
	if instanceWide && !s.isInstanceAdminReach(actor) {
		return nil, errutil.Forbidden("Instance-wide usage can only be read by an instance admin on a self-hosted instance.")
	}
	org, err := s.deps.Orgs.FindOrg(ctx, orgID)
	if err != nil {
		return nil, err
	}
	if org == nil {
		return nil, errutil.NotFound("Organization with ID '%s' not found", orgID)
	}

	notBrokenDown := errutil.BadRequest("'%s' is not a usage dimension that can be broken down by scope.", dimensionKey)
	dimension, ok := models.BreakdownDimensionFromKey(dimensionKey)
	if !ok {
		return nil, notBrokenDown
	}
	rootOrgID, scope := "", licensemodels.WholeInstance()
	if !instanceWide {
		rootOrgID = org.ID
		if org.RootOrgID != "" {
			rootOrgID = org.RootOrgID
		}
		scope = licensemodels.OrgUsage(rootOrgID)
	}
	usage, counted, err := s.deps.Usage.UsageBreakdown(ctx, dimension.Meter, scope)
	if err != nil {
		return nil, err
	}
	if !counted {
		return nil, notBrokenDown
	}

	var roster []models.BreakdownOrg
	var projectNames map[string]string
	if dimension.Scoped {
		orgs, err := s.deps.Orgs.ListOrgTree(ctx, rootOrgID)
		if err != nil {
			return nil, err
		}
		for _, member := range orgs {
			roster = append(roster, models.BreakdownOrg{ID: member.ID, Name: member.Name, RootOrgID: member.RootOrgID})
		}
		if projectIDs := dimension.ProjectIDsIn(usage); len(projectIDs) > 0 {
			if projectNames, err = s.deps.Projects.ProjectNames(ctx, projectIDs); err != nil {
				return nil, err
			}
		}
	}
	breakdown := models.AssembleUsageBreakdown(dimension, usage, roster, projectNames, rootOrgID)
	return &breakdown, nil
}

// BillableOrganizations are the root orgs whose billing the actor reads: their own, or every one
// for a self-hosted instance admin, because one license covers them all.
func (s *Service) BillableOrganizations(ctx context.Context, actor *auth.Identity, orgID, search string, limit, offset int) (orgs []Org, totalCount int, err error) {
	if err := s.assertBillingRead(ctx, actor, orgID); err != nil {
		return nil, 0, err
	}
	if s.isInstanceAdminReach(actor) {
		return s.deps.Orgs.ListRootOrgs(ctx, search, limit, offset)
	}
	// The read check refuses a sub-org, so orgID is the actor's root and the list is that one org.
	org, err := s.deps.Orgs.FindOrg(ctx, orgID)
	if err != nil {
		return nil, 0, err
	}
	if org == nil {
		return nil, 0, errutil.NotFound("Organization with ID '%s' not found", orgID)
	}
	term := strings.ToLower(search)
	if term != "" && !strings.Contains(strings.ToLower(org.Name), term) && !strings.Contains(strings.ToLower(org.Slug), term) {
		return []Org{}, 0, nil
	}
	if offset > 0 {
		return []Org{}, 1, nil
	}
	return []Org{*org}, 1, nil
}
