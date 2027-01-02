// Package service answers SCEP operations for certificate profiles and application bindings.
package service

import (
	"context"
	"log/slog"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/scep/models"
	"github.com/infisical/api/internal/domain/certificates/scep/store"
	"github.com/infisical/api/internal/platform/errutil"
)

type Deps struct {
	Store store.Store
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

// TODO(port): certificates-core — GetCACert needs the CA chain and the KMS-decrypted RA certificate
// (loadScepContext), and PKIOperation the CMS envelope handling plus issuance through the profile's CA.

func (s *Service) CACert(context.Context, Scope) ([]byte, error) {
	return nil, errutil.NotImplemented("SCEP GetCACert is not available yet")
}

func (s *Service) PKIOperation(context.Context, Scope, []byte, string) ([]byte, error) {
	return nil, errutil.NotImplemented("SCEP PKIOperation is not available yet")
}

// TODO(port): certificates-policies — dynamic challenges need the PKI resource and application permission
// checks before the challenge row is written.

func (s *Service) GenerateDynamicChallenge(context.Context, Scope) (string, error) {
	return "", errutil.NotImplemented("SCEP dynamic challenges are not available yet")
}
