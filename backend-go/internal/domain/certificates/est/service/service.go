// Package service resolves and authenticates EST (RFC 7030) requests against profiles, application bindings
// and legacy certificate templates.
package service

import (
	"context"
	"errors"
	"log/slog"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/est/models"
	"github.com/infisical/api/internal/domain/certificates/est/store"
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

// ErrAuthenticationRequired means the request carried no Authorization header; the handler answers with a
// Basic challenge rather than an error body.
var ErrAuthenticationRequired = errors.New("est: authentication required")

// Scope names the target of a request: Identifier for the legacy routes (a profile or template id), or
// ApplicationID with ProfileID for the application routes.
type Scope struct {
	Identifier    string
	ApplicationID uuid.UUID
	ProfileID     uuid.UUID
}

func (s Scope) isApplication() bool { return s.ApplicationID != uuid.Nil }

type EnrollInput struct {
	Scope         Scope
	Authorization string
	CSR           string
	ClientCert    string
	Reenroll      bool
}

var errTargetNotFound = errutil.NotFound("Certificate template or profile not found")

// resolveIdentifier tries the identifier as an EST profile first, then as a template with an EST configuration.
func (s *Service) resolveIdentifier(ctx context.Context, identifier string) (*models.Target, error) {
	id, err := uuid.Parse(identifier)
	if err != nil {
		return nil, nil
	}
	profile, err := s.deps.Store.FindProfile(ctx, id)
	if err != nil {
		return nil, err
	}
	if profile != nil {
		if target := profile.ESTTarget(); target != nil {
			return target, nil
		}
	}
	template, err := s.deps.Store.FindTemplate(ctx, id)
	if err != nil || template == nil {
		return nil, err
	}
	return template.ESTTarget(), nil
}

func (s *Service) resolveApplication(ctx context.Context, applicationID, profileID uuid.UUID) (*models.Target, error) {
	profile, err := s.deps.Store.FindProfile(ctx, profileID)
	if err != nil {
		return nil, err
	}
	if profile == nil {
		return nil, errutil.NotFound("Certificate profile with ID '%s' not found. List your organization's certificate profiles with GET /api/v1/cert-manager/certificate-profiles to find the right ID.", profileID)
	}
	binding, err := s.deps.Store.FindApplicationBinding(ctx, applicationID, profileID)
	if err != nil {
		return nil, err
	}
	if binding == nil {
		return nil, errutil.NotFound("Profile '%s' is not attached to application '%s'.", profileID, applicationID)
	}
	if binding.ConfigID == nil {
		return nil, errutil.NotFound("EST configuration not found for this Application/Profile pair.")
	}
	if binding.Config == nil {
		return nil, errutil.NotFound("EST configuration not found.")
	}
	appID := applicationID
	return &models.Target{Kind: models.TargetProfile, ID: profileID, ApplicationID: &appID, ProjectID: profile.ProjectID, Config: binding.Config}, nil
}

func (s *Service) resolve(ctx context.Context, scope Scope) (*models.Target, error) {
	if scope.isApplication() {
		return s.resolveApplication(ctx, scope.ApplicationID, scope.ProfileID)
	}
	target, err := s.resolveIdentifier(ctx, scope.Identifier)
	if err != nil {
		return nil, err
	}
	if target == nil {
		return nil, errTargetNotFound
	}
	return target, nil
}

// authenticate follows the TS preHandler: the Basic challenge comes before any lookup, so an unknown
// target is only reported to a client that sent credentials.
func (s *Service) authenticate(ctx context.Context, scope Scope, authorization string) (*models.Target, error) {
	if authorization == "" {
		return nil, ErrAuthenticationRequired
	}
	target, err := s.resolve(ctx, scope)
	if err != nil {
		return nil, err
	}
	if err := target.Config.Authenticate(authorization); err != nil {
		return nil, err
	}
	return target, nil
}

// Enroll handles simpleenroll and simplereenroll and returns the issued certificate as base64 PKCS#7.
func (s *Service) Enroll(ctx context.Context, in EnrollInput) (string, error) {
	if _, err := s.authenticate(ctx, in.Scope, in.Authorization); err != nil {
		return "", err
	}
	// TODO(port): certificates-core — bootstrap/client-certificate chain checks, plan check and issuance
	// through the profile's CA (certificateEstV3.simpleEnrollByProfile / certificateEst.simpleEnroll).
	return "", errutil.NotImplemented("EST enrollment is not available yet")
}

// CACerts returns the target's CA chain as base64 PKCS#7. The route is unauthenticated, per RFC 7030.
func (s *Service) CACerts(ctx context.Context, scope Scope) (string, error) {
	if _, err := s.resolve(ctx, scope); err != nil {
		return "", err
	}
	// TODO(port): certificates-core — CA certificate chain decryption (getCaCertsByProfile / getCaCerts).
	return "", errutil.NotImplemented("EST CA certificates are not available yet")
}
