package service

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretsharing/models"
	"github.com/infisical/api/internal/platform/auth"
)

// brandingOrg checks settings access when an actor is given (the public share page passes none) and
// resolves the root organization that owns the branding, or reports that the plan has no branding.
func (s *Service) brandingOrg(ctx context.Context, actor *auth.Identity, orgID uuid.UUID) (uuid.UUID, *models.OrgPolicy, bool, error) {
	if actor != nil {
		if err := s.deps.OrgAccess.AssertManageSettings(ctx, actor, orgID); err != nil {
			return uuid.Nil, nil, false, err
		}
	}
	enabled, err := s.deps.Plans.HasBranding(ctx, orgID)
	if err != nil || !enabled {
		return uuid.Nil, nil, false, err
	}
	policy, err := s.deps.Orgs.Policy(ctx, orgID)
	if err != nil {
		return uuid.Nil, nil, false, err
	}
	if policy == nil {
		return orgID, nil, true, nil
	}
	return policy.RootOrgID, policy, true, nil
}

// Branding returns nil when the plan lacks branding or the organization configured none.
func (s *Service) Branding(ctx context.Context, actor *auth.Identity, orgID uuid.UUID) (*models.Branding, error) {
	rootID, policy, enabled, err := s.brandingOrg(ctx, actor, orgID)
	if err != nil || !enabled {
		return nil, err
	}
	types, err := s.deps.Assets.ListAssetTypes(ctx, rootID)
	if err != nil {
		return nil, err
	}
	branding := &models.Branding{}
	for _, t := range types {
		switch t {
		case models.AssetBrandLogo:
			branding.HasLogo = true
		case models.AssetBrandFavicon:
			branding.HasFavicon = true
		}
	}
	hasConfig := policy != nil && policy.HasBrandConfig
	if !hasConfig && !branding.HasLogo && !branding.HasFavicon {
		return nil, nil //nolint:nilnil // nothing configured
	}
	if hasConfig {
		branding.PrimaryColor, branding.SecondaryColor = policy.BrandPrimaryColor, policy.BrandSecondaryColor
	}
	return branding, nil
}

func (s *Service) BrandAsset(ctx context.Context, actor *auth.Identity, orgID uuid.UUID, assetType models.AssetType) (*models.Asset, error) {
	rootID, _, enabled, err := s.brandingOrg(ctx, actor, orgID)
	if err != nil || !enabled {
		return nil, err
	}
	return s.deps.Assets.FindAsset(ctx, rootID, assetType)
}

// UploadAsset stores the image under the actor's organization, as the TS service does.
func (s *Service) UploadAsset(ctx context.Context, actor *auth.Identity, assetType models.AssetType, asset models.Asset) error {
	if err := s.deps.OrgAccess.AssertManageSettings(ctx, actor, actor.OrgID); err != nil {
		return err
	}
	return s.deps.Assets.UpsertAsset(ctx, actor.OrgID, assetType, asset)
}

func (s *Service) DeleteAsset(ctx context.Context, actor *auth.Identity, assetType models.AssetType) error {
	if err := s.deps.OrgAccess.AssertManageSettings(ctx, actor, actor.OrgID); err != nil {
		return err
	}
	return s.deps.Assets.DeleteAssets(ctx, actor.OrgID, assetType)
}
