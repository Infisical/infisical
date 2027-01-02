// Package service answers SCEP operations for certificate profiles and application bindings.
package service

import (
	"context"
	"log/slog"

	"github.com/google/uuid"

	estmodels "github.com/infisical/api/internal/domain/certificates/est/models"
	"github.com/infisical/api/internal/domain/certificates/scep/models"
	"github.com/infisical/api/internal/domain/certificates/scep/store"
	"github.com/infisical/api/internal/platform/errutil"
)

type Deps struct {
	Store store.Store
	CAs   CAs
	Plans Plans
}

// CA is what SCEP needs of a profile's certificate authority. For an internal CA with an active certificate,
// Certificate and ChainPEM hold it and its chain up to the root.
type CA struct {
	ProjectID string
	Internal  bool
	// Unsupported is set when the CA has a composite (post-quantum hybrid) key or certificate, which SCEP clients cannot use.
	Unsupported bool
	Certificate []byte
	ChainPEM    string
}

type CAs interface {
	// FindCA returns the CA, or nil when it does not exist.
	FindCA(ctx context.Context, caID uuid.UUID) (*CA, error)
}

// Plans answers whether the organization owning a project may use SCEP.
type Plans interface {
	AllowsSCEP(ctx context.Context, projectID string) (bool, error)
}

type Service struct {
	deps   *Deps
	logger *slog.Logger
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{deps: deps, logger: logger}
}

// Scope is the profile a request targets, optionally through a PKI application.
type Scope struct {
	ProfileID     uuid.UUID
	ApplicationID *uuid.UUID
}

// configID resolves the SCEP configuration the scope points at; nil when none is attached.
func (s *Service) configID(ctx context.Context, scope Scope) (*uuid.UUID, error) {
	profile, err := s.deps.Store.FindProfile(ctx, scope.ProfileID)
	if err != nil {
		return nil, err
	}
	if profile == nil || (scope.ApplicationID == nil && !profile.ServesSCEP()) {
		return nil, errutil.NotFound("SCEP profile not found")
	}
	if scope.ApplicationID == nil {
		return profile.ConfigID, nil
	}
	binding, err := s.deps.Store.FindApplicationBinding(ctx, *scope.ApplicationID, scope.ProfileID)
	if err != nil {
		return nil, err
	}
	if binding == nil {
		return nil, errutil.NotFound("Profile '%s' is not attached to application '%s'.", scope.ProfileID, *scope.ApplicationID)
	}
	return binding.ConfigID, nil
}

// CACaps answers GetCACaps. It needs no credentials and advertises renewal only when the configuration allows it.
func (s *Service) CACaps(ctx context.Context, scope Scope) (string, error) {
	configID, err := s.configID(ctx, scope)
	if err != nil {
		return "", err
	}
	allowRenewal := false
	if configID != nil {
		config, err := s.deps.Store.FindConfig(ctx, *configID)
		if err != nil {
			return "", err
		}
		allowRenewal = config != nil && config.AllowCertBasedRenewal
	}
	return models.Capabilities(allowRenewal), nil
}

type enrollmentContext struct {
	profile *models.Profile
	config  *models.Config
	ca      *CA
}

// loadContext resolves everything an enrollment operation needs, with the TS loadScepContext checks in order.
func (s *Service) loadContext(ctx context.Context, scope Scope) (*enrollmentContext, error) {
	profile, err := s.deps.Store.FindProfile(ctx, scope.ProfileID)
	if err != nil {
		return nil, err
	}
	if profile == nil {
		return nil, errutil.NotFound("Certificate profile not found")
	}
	if scope.ApplicationID == nil && !profile.ServesSCEP() {
		return nil, errutil.BadRequest("Profile is not configured for SCEP enrollment")
	}
	configID := profile.ConfigID
	if scope.ApplicationID != nil {
		binding, err := s.deps.Store.FindApplicationBinding(ctx, *scope.ApplicationID, scope.ProfileID)
		if err != nil {
			return nil, err
		}
		if binding == nil {
			return nil, errutil.NotFound("Profile '%s' is not attached to application '%s'.", scope.ProfileID, *scope.ApplicationID)
		}
		configID = binding.ConfigID
	}
	if configID == nil {
		if scope.ApplicationID != nil {
			return nil, errutil.BadRequest("SCEP enrollment is not configured for this profile on the Application.")
		}
		return nil, errutil.BadRequest("SCEP enrollment not configured for this profile")
	}
	if profile.CaID == nil {
		return nil, errutil.BadRequest("SCEP enrollment requires a Certificate Authority")
	}
	ca, err := s.deps.CAs.FindCA(ctx, *profile.CaID)
	if err != nil {
		return nil, err
	}
	if ca == nil || ca.ProjectID != profile.ProjectID {
		return nil, errutil.NotFound("Certificate Authority not found")
	}
	config, err := s.deps.Store.FindConfig(ctx, *configID)
	if err != nil {
		return nil, err
	}
	if config == nil {
		return nil, errutil.NotFound("SCEP configuration not found")
	}
	allowed, err := s.deps.Plans.AllowsSCEP(ctx, profile.ProjectID)
	if err != nil {
		return nil, err
	}
	if !allowed {
		return nil, errutil.BadRequest("Failed to perform SCEP operation due to plan restriction. Upgrade to the Enterprise plan.")
	}
	if ca.Unsupported {
		s.logger.WarnContext(ctx, "SCEP request refused: the CA has a composite key or certificate", "profileId", profile.ID, "caId", *profile.CaID)
		return nil, errutil.BadRequest("SCEP enrollment is not available for this profile.")
	}
	return &enrollmentContext{profile: profile, config: config, ca: ca}, nil
}

// CACert answers GetCACert with a degenerate PKCS#7 holding the RA certificate and, for an internal CA whose
// configuration asks for it, the CA certificate and its chain.
func (s *Service) CACert(ctx context.Context, scope Scope) ([]byte, error) {
	ec, err := s.loadContext(ctx, scope)
	if err != nil {
		return nil, err
	}
	raCerts := estmodels.ParsePEMCertificates(ec.config.RACertificate)
	if len(raCerts) == 0 {
		return nil, errutil.InternalServer("Failed to parse the SCEP RA certificate")
	}
	certs := [][]byte{raCerts[0].Raw}
	if ec.ca.Internal && ec.config.IncludeCACertInResponse && ec.ca.Certificate != nil {
		certs = append(certs, ec.ca.Certificate)
		for _, cert := range estmodels.ParsePEMCertificates(ec.ca.ChainPEM) {
			certs = append(certs, cert.Raw)
		}
	}
	bundle, err := estmodels.CertsOnlyPKCS7(certs)
	if err != nil {
		return nil, errutil.InternalServer("Failed to build the GetCACert response").WithErrf("scep.CACert: %w", err)
	}
	return bundle, nil
}

// TODO(port): certificates-core — PKIOperation needs the CMS envelope handling plus issuance through the profile's CA.

func (s *Service) PKIOperation(context.Context, Scope, []byte, string) ([]byte, error) {
	return nil, errutil.NotImplemented("SCEP PKIOperation is not available yet")
}

// TODO(port): certificates-policies — dynamic challenges need the PKI resource and application permission
// checks before the challenge row is written.

func (s *Service) GenerateDynamicChallenge(context.Context, Scope) (string, error) {
	return "", errutil.NotImplemented("SCEP dynamic challenges are not available yet")
}
