package service

import (
	"context"
	"errors"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certauthority/models"
	"github.com/infisical/api/internal/domain/certificates/certauthority/store"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// UpdateInput changes a CA; nil fields stay as they are. Revocation is ignored for external CAs.
type UpdateInput struct {
	Name                       *string
	Status                     *models.Status
	HasDeleteProtection        *bool
	RequireTemplateForIssuance *bool
	Revocation                 models.RevocationSettings
	ExternalConfiguration      []byte
}

// Updated is the saved CA and, when its CRL could not be rebuilt after a validity change, why.
type Updated struct {
	View       *View
	CrlWarning string
}

// Update applies the TS order: org, Edit, then ManageDeleteProtection only when protection changes,
// then the type, plan gates and expiry.
func (s *Service) Update(ctx context.Context, actor *auth.Identity, caType models.Type, id uuid.UUID, in UpdateInput) (*Updated, error) {
	// Primary: the update guards a write against the state it reads.
	ca, err := s.deps.Store.FindByID(ctx, pgtx.Primary, id)
	if err != nil {
		return nil, err
	}
	if ca == nil {
		return nil, caNotFound(id)
	}
	if err := s.assertInActorOrg(ctx, actor, ca); err != nil {
		return nil, err
	}
	if err := s.deps.Access.AssertCA(ctx, actor, ca.ProjectID(), ca.ID(), ca.Name(), ActionEdit); err != nil {
		return nil, err
	}
	deleteProtectionChanges := in.HasDeleteProtection != nil && *in.HasDeleteProtection != ca.HasDeleteProtection()
	if deleteProtectionChanges {
		if err := s.deps.Access.AssertCA(ctx, actor, ca.ProjectID(), ca.ID(), ca.Name(), ActionManageDeleteProtection); err != nil {
			return nil, err
		}
	}
	if ca.Type() != caType {
		return nil, caTypeMismatch(id, caType)
	}
	if !ca.IsInternal() {
		p, err := s.deps.Providers.provider(caType)
		if err != nil {
			return nil, err
		}
		ext := ExternalUpdate{Name: in.Name, Status: in.Status, Configuration: in.ExternalConfiguration}
		if deleteProtectionChanges {
			ext.HasDeleteProtection = in.HasDeleteProtection
		}
		updated, err := p.Update(ctx, actor, ca, ext)
		if err != nil {
			return nil, err
		}
		v, err := s.view(ctx, updated, pgtx.Primary)
		if err != nil {
			return nil, err
		}
		return &Updated{View: v}, nil
	}

	if err := s.assertRevocationPlan(ctx, ca, in.Revocation); err != nil {
		return nil, err
	}
	current := ca.Internal()
	validityChanges := in.Revocation.CrlValidityDays != nil && *in.Revocation.CrlValidityDays != current.CrlValidityDays
	if expiredAt := ca.ExpiredAt(s.deps.Now()); validityChanges && expiredAt != nil {
		return nil, errutil.BadRequest("Failed to change the CRL validity period because CA '%s' expired on %s. Renew the CA first.", ca.Name(), isoTime(*expiredAt))
	}

	if in.Name != nil {
		ca.Rename(*in.Name)
	}
	if in.Status != nil {
		if err := ca.SetStatus(*in.Status); err != nil {
			return nil, err
		}
	}
	if deleteProtectionChanges {
		ca.SetDeleteProtection(*in.HasDeleteProtection)
	}
	if in.RequireTemplateForIssuance != nil {
		ca.RequireTemplateForIssuance(*in.RequireTemplateForIssuance)
	}
	if err := ca.UpdateRevocationSettings(in.Revocation); err != nil {
		return nil, err
	}
	var saved *models.CA
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		var err error
		saved, err = st.CAs.Save(ctx, ca)
		if errors.Is(err, store.ErrDuplicateName) {
			return duplicateName(ca.Name())
		}
		return err
	})
	if err != nil {
		return nil, err
	}
	out := &Updated{View: &View{CA: saved, KeySource: models.KeySourceInfisical}}
	if validityChanges {
		out.CrlWarning = s.rebuildCrlAfterChange(ctx, saved, models.CrlTriggerValidityChange)
	}
	return out, nil
}

func (s *Service) assertRevocationPlan(ctx context.Context, ca *models.CA, next models.RevocationSettings) error {
	plan, _, err := s.plan(ctx, ca.ProjectID())
	if err != nil {
		return err
	}
	current := ca.Internal()
	crlAllowed := plan.Has(licensemodels.FeatureCaCrl)
	if next.SetCrlDistributionPointUrls && !crlAllowed {
		if added := addedUrls(current.CrlDistributionPointUrls, next.CrlDistributionPointUrls); len(added) > 0 {
			return errutil.BadRequest("Failed to add the CRL distribution point '%s' due to plan restriction. Upgrade plan to use certificate revocation lists.", added[0])
		}
	}
	if next.IsOcspEnabled != nil && *next.IsOcspEnabled && !current.IsOcspEnabled && !plan.Has(licensemodels.FeaturePkiOcsp) {
		return errutil.BadRequest("Failed to enable OCSP due to plan restriction. Upgrade plan to use OCSP.")
	}
	if d := next.CrlValidityDays; d != nil && *d != current.CrlValidityDays && *d != models.DefaultCrlValidityDays && !crlAllowed {
		return errutil.BadRequest("Failed to change the CRL validity period due to plan restriction. Upgrade plan to configure CRL validity.")
	}
	return nil
}
