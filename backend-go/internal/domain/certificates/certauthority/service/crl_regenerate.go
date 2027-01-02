package service

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certauthority/models"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// RegenerateCrl re-signs the CA's CRL on request and records the REGENERATE_CA_CRL event for actor.
func (s *Service) RegenerateCrl(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*RebuiltCrl, error) {
	ca, err := s.loadInternal(ctx, actor, id, ActionEdit)
	if err != nil {
		return nil, err
	}
	plan, _, err := s.plan(ctx, ca.ProjectID())
	if err != nil {
		return nil, err
	}
	if !plan.Has(licensemodels.FeatureCaCrl) {
		return nil, errutil.BadRequest("Failed to regenerate the CRL due to plan restriction. Upgrade plan to regenerate CRLs on demand.")
	}
	if ca.Internal().ActiveCaCertID == nil {
		return nil, errutil.BadRequest("CA '%s' has no certificate yet. Generate or install its CA certificate before regenerating the CRL.", ca.Name())
	}
	if expiredAt := ca.ExpiredAt(s.deps.Now()); expiredAt != nil {
		return nil, errutil.BadRequest("CA '%s' expired on %s. Renew the CA to regenerate its CRL.", ca.Name(), expiredAt.UTC().Format("2006-01-02T15:04:05.000Z"))
	}
	rebuilt, err := s.rebuildCrl(ctx, ca)
	if err != nil {
		return nil, err
	}
	if s.deps.CrlEvents != nil {
		s.deps.CrlEvents.CrlRegenerated(ctx, actor, ca, rebuilt.Crl, models.CrlTriggerManual)
	}
	return rebuilt, nil
}
