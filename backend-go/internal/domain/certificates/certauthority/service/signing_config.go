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
	"github.com/infisical/api/internal/platform/x509util"
)

// SigningConnections checks that the actor may use an app connection of the provider behind an external
// signing type for a resource in the CA's project.
type SigningConnections interface {
	AssertUsable(ctx context.Context, actor *auth.Identity, t models.SigningConfigType, connectionID uuid.UUID, projectID string) error
}

// SigningConfigView is a CA's signing configuration; Config is nil for a root CA, which signs itself.
type SigningConfigView struct {
	CA     *models.CA
	Config *models.SigningConfig
}

// AutoRenewalView is a CA's auto-renewal setting.
type AutoRenewalView struct {
	CA          *models.CA
	AutoRenewal *models.AutoRenewal
}

func internalCaNotFound(caID uuid.UUID) error {
	return errutil.NotFound("Internal CA with caId %s not found", caID)
}

// loadForSigning reads the CA for the signing-config use cases in the TS order: existence, org, the
// per-CA access check, then the internal configuration.
func (s *Service) loadForSigning(ctx context.Context, actor *auth.Identity, caID uuid.UUID, action ResourceAction) (*models.CA, error) {
	from := pgtx.Primary
	if action == ActionRead {
		from = pgtx.Replica
	}
	ca, err := s.deps.Store.FindByID(ctx, from, caID)
	if err != nil {
		return nil, err
	}
	if ca == nil {
		return nil, caNotFound(caID)
	}
	if err := s.assertInActorOrg(ctx, actor, ca); err != nil {
		return nil, err
	}
	if err := s.deps.Access.AssertCA(ctx, actor, ca.ProjectID(), ca.ID(), ca.Name(), action); err != nil {
		return nil, err
	}
	if !ca.IsInternal() {
		return nil, internalCaNotFound(caID)
	}
	return ca, nil
}

type CreateSigningConfigInput struct {
	Type            models.SigningConfigType
	ParentCaID      *uuid.UUID
	AppConnectionID *uuid.UUID
	Destination     *models.Destination
}

// CreateSigningConfig sets how an intermediate CA is signed, replacing a config of another type.
func (s *Service) CreateSigningConfig(ctx context.Context, actor *auth.Identity, caID uuid.UUID, in CreateSigningConfigInput) (*SigningConfigView, error) {
	ca, err := s.loadForSigning(ctx, actor, caID, ActionEdit)
	if err != nil {
		return nil, err
	}
	internal := ca.Internal()
	if internal.Type == models.InternalRoot {
		return nil, errutil.BadRequest("Root CAs are self-signed and do not require a signing configuration")
	}
	if in.Type.IsExternal() && x509util.KeyAlgorithm(internal.KeyAlgorithm).IsComposite() {
		return nil, errutil.BadRequest("Certificate authority '%s' has a composite key, and external CA providers can't sign composite certificates. Sign it with a composite Infisical CA, or upload a certificate signed by your own composite root.", ca.Name())
	}
	// Primary: the existing config decides what this write replaces.
	existing, err := s.deps.Store.FindSigningConfig(ctx, pgtx.Primary, internal.ID)
	if err != nil {
		return nil, err
	}
	if existing != nil && existing.SameType(in.Type) {
		return nil, errSigningConfigExists()
	}
	cfg, err := models.NewSigningConfig(models.NewSigningConfigInput{
		InternalCaID: internal.ID, Type: in.Type, ParentCaID: in.ParentCaID,
		AppConnectionID: in.AppConnectionID, Destination: in.Destination,
	})
	if err != nil {
		return nil, err
	}
	if in.Type.IsExternal() && in.AppConnectionID != nil {
		if err := s.deps.SigningConnections.AssertUsable(ctx, actor, in.Type, *in.AppConnectionID, ca.ProjectID()); err != nil {
			return nil, err
		}
	}
	// An org already signing through a provider may switch between providers; only introducing one needs the plan.
	if in.Type.IsExternal() && (existing == nil || !existing.Type().IsExternal()) {
		plan, err := s.deps.Licenses.Plan(ctx, actor.OrgID)
		if err != nil {
			return nil, err
		}
		if !plan.Has(licensemodels.FeaturePkiEnterpriseCaIntegrations) {
			return nil, errutil.BadRequest("Failed to sign this certificate authority through a third-party provider due to plan restriction. Upgrade plan to connect an external certificate authority.")
		}
	}

	var created *models.SigningConfig
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		if existing != nil {
			if err := st.CAs.DeleteSigningConfig(ctx, existing.ID()); err != nil {
				return err
			}
		}
		var err error
		created, err = st.CAs.CreateSigningConfig(ctx, cfg)
		return err
	})
	if errors.Is(err, store.ErrSigningConfigExists) {
		return nil, errSigningConfigExists()
	}
	if err != nil {
		return nil, err
	}
	return &SigningConfigView{CA: ca, Config: created}, nil
}

func errSigningConfigExists() error {
	return errutil.BadRequest("Signing configuration already exists for this CA. Use update instead.")
}

// GetSigningConfig returns the CA's signing configuration; a root CA has none.
func (s *Service) GetSigningConfig(ctx context.Context, actor *auth.Identity, caID uuid.UUID) (*SigningConfigView, error) {
	ca, err := s.loadForSigning(ctx, actor, caID, ActionRead)
	if err != nil {
		return nil, err
	}
	internal := ca.Internal()
	if internal.Type == models.InternalRoot {
		return &SigningConfigView{CA: ca}, nil
	}
	cfg, err := s.deps.Store.FindSigningConfig(ctx, pgtx.Replica, internal.ID)
	if err != nil {
		return nil, err
	}
	if cfg == nil {
		return nil, models.NoSigningConfig()
	}
	return &SigningConfigView{CA: ca, Config: cfg}, nil
}

// UpdateSigningConfig changes the fields the CA's signing type uses; the type itself never changes.
func (s *Service) UpdateSigningConfig(ctx context.Context, actor *auth.Identity, caID uuid.UUID, ch models.SigningChange) (*SigningConfigView, error) {
	ca, err := s.loadForSigning(ctx, actor, caID, ActionEdit)
	if err != nil {
		return nil, err
	}
	// Primary: the config read here is the one written back.
	cfg, err := s.deps.Store.FindSigningConfig(ctx, pgtx.Primary, ca.Internal().ID)
	if err != nil {
		return nil, err
	}
	if cfg == nil {
		return nil, models.NoSigningConfig()
	}
	if cfg.Type().IsExternal() && ch.AppConnectionID != nil {
		if err := s.deps.SigningConnections.AssertUsable(ctx, actor, cfg.Type(), *ch.AppConnectionID, ca.ProjectID()); err != nil {
			return nil, err
		}
	}
	changed, err := cfg.Reconfigure(ch)
	if err != nil {
		return nil, err
	}
	if !changed {
		return &SigningConfigView{CA: ca, Config: cfg}, nil
	}
	saved, err := s.deps.Store.SaveSigningConfig(ctx, cfg)
	if err != nil {
		return nil, err
	}
	if saved == nil {
		return nil, models.NoSigningConfig()
	}
	return &SigningConfigView{CA: ca, Config: saved}, nil
}

func (s *Service) autoRenewalOf(ctx context.Context, from pgtx.ReadFrom, ca *models.CA) (*models.AutoRenewal, error) {
	a, err := s.deps.Store.FindAutoRenewal(ctx, from, ca.Internal().ID)
	if err != nil {
		return nil, err
	}
	if a == nil {
		return nil, internalCaNotFound(ca.ID())
	}
	return a, nil
}

func (s *Service) GetAutoRenewal(ctx context.Context, actor *auth.Identity, caID uuid.UUID) (*AutoRenewalView, error) {
	ca, err := s.loadForSigning(ctx, actor, caID, ActionRead)
	if err != nil {
		return nil, err
	}
	a, err := s.autoRenewalOf(ctx, pgtx.Replica, ca)
	if err != nil {
		return nil, err
	}
	return &AutoRenewalView{CA: ca, AutoRenewal: a}, nil
}

func (s *Service) UpdateAutoRenewal(ctx context.Context, actor *auth.Identity, caID uuid.UUID, ch models.AutoRenewalChange) (*AutoRenewalView, error) {
	ca, err := s.loadForSigning(ctx, actor, caID, ActionEdit)
	if err != nil {
		return nil, err
	}
	a, err := s.autoRenewalOf(ctx, pgtx.Primary, ca)
	if err != nil {
		return nil, err
	}
	rc := models.AutoRenewalContext{CA: ca}
	if ch.NeedsSigningConfig(ca) {
		if rc.SigningConfig, err = s.deps.Store.FindSigningConfig(ctx, pgtx.Primary, ca.Internal().ID); err != nil {
			return nil, err
		}
	}
	changed, err := a.Reconfigure(ch, rc)
	if err != nil {
		return nil, err
	}
	if !changed {
		return &AutoRenewalView{CA: ca, AutoRenewal: a}, nil
	}
	saved, err := s.deps.Store.SaveAutoRenewal(ctx, ca.Internal().ID, a)
	if err != nil {
		return nil, err
	}
	if saved == nil {
		return nil, internalCaNotFound(ca.ID())
	}
	return &AutoRenewalView{CA: ca, AutoRenewal: saved}, nil
}

// InstallThroughProvider checks that the CA can get its certificate from the provider its signing config
// names, then starts the installation.
func (s *Service) InstallThroughProvider(ctx context.Context, actor *auth.Identity, caID uuid.UUID, provider models.SigningConfigType, maxPathLength int) (*models.CA, error) {
	ca, err := s.loadForSigning(ctx, actor, caID, ActionEdit)
	if err != nil {
		return nil, err
	}
	internal := ca.Internal()
	cfg, err := s.deps.Store.FindSigningConfig(ctx, pgtx.Primary, internal.ID)
	if err != nil {
		return nil, err
	}
	if cfg == nil {
		return nil, models.NoSigningConfig()
	}
	if err := cfg.AssertInstallableThrough(provider); err != nil {
		return nil, err
	}
	if _, err := pathLengthForRequest(internal.MaxPathLength, &maxPathLength, true); err != nil {
		return nil, err
	}
	a, err := s.autoRenewalOf(ctx, pgtx.Primary, ca)
	if err != nil {
		return nil, err
	}
	if err := a.AssertNoInstallationInFlight(); err != nil {
		return nil, err
	}
	// TODO(port): ca-internal — the ca-auto-renewal queue jobs that request the certificate from
	// Venafi, Azure AD CS and ADCS are not ported; marking the CA pending without a worker would strand it.
	return nil, errutil.NotImplemented("Installing a CA certificate through %s is not available in this server yet", provider)
}

// ensureManualSigning records that an intermediate CA with an imported certificate is signed by hand,
// unless it already has a signing configuration.
func (s *Service) ensureManualSigning(ctx context.Context, internalCaID uuid.UUID) error {
	existing, err := s.deps.Store.FindSigningConfig(ctx, pgtx.Primary, internalCaID)
	if err != nil || existing != nil {
		return err
	}
	cfg, err := models.NewSigningConfig(models.NewSigningConfigInput{InternalCaID: internalCaID, Type: models.SigningManual})
	if err != nil {
		return err
	}
	if _, err := s.deps.Store.CreateSigningConfig(ctx, cfg); err != nil && !errors.Is(err, store.ErrSigningConfigExists) {
		return err
	}
	return nil
}

// signWithInternalParent records that parentCaID signs the intermediate CA, replacing any other config.
func (s *Service) signWithInternalParent(ctx context.Context, internalCaID, parentCaID uuid.UUID) error {
	cfg, err := models.NewSigningConfig(models.NewSigningConfigInput{InternalCaID: internalCaID, Type: models.SigningInternal, ParentCaID: &parentCaID})
	if err != nil {
		return err
	}
	return s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		existing, err := st.CAs.FindSigningConfig(ctx, pgtx.Primary, internalCaID)
		if err != nil {
			return err
		}
		if existing != nil && existing.SignedByInternalParent(parentCaID) {
			return nil
		}
		if existing != nil {
			if err := st.CAs.DeleteSigningConfig(ctx, existing.ID()); err != nil {
				return err
			}
		}
		_, err = st.CAs.CreateSigningConfig(ctx, cfg)
		return err
	})
}
