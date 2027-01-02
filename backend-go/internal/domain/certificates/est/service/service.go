// Package service resolves and authenticates EST (RFC 7030) requests against profiles, application bindings
// and legacy certificate templates.
package service

import (
	"context"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"log/slog"
	"net/url"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/est/models"
	"github.com/infisical/api/internal/domain/certificates/est/store"
	"github.com/infisical/api/internal/platform/errutil"
)

type Deps struct {
	Store        store.Store
	CAs          CAs
	Plans        Plans
	Certificates Certificates
	Chains       ChainDecrypter
	Signer       Signer
}

// CA is the active certificate of an internal CA, with its chain up to the root (PEM).
type CA struct {
	ProjectID   string
	Certificate []byte
	ChainPEM    string
}

// CAs reads internal CA certificates.
type CAs interface {
	// ActiveCertificate returns the CA's active certificate; nil when the CA is missing or not internal.
	ActiveCertificate(ctx context.Context, caID uuid.UUID) (*CA, error)
	// Certificates returns every certificate version the CA has held, each with its chain.
	Certificates(ctx context.Context, caID uuid.UUID) ([]CA, error)
}

// Plans answers whether the organization owning a project may use EST.
type Plans interface {
	AllowsEST(ctx context.Context, projectID string) (bool, error)
}

// StoredCertificate is an issued certificate as the renewal checks need it.
type StoredCertificate struct {
	ID            uuid.UUID
	ProfileID     *uuid.UUID
	ApplicationID *uuid.UUID
	Revoked       bool
	Deleted       bool
}

// Certificates finds issued certificates by CA and any spelling of their serial number, deleted ones first.
// It reads the primary so a certificate revoked a moment ago cannot renew through replica lag.
type Certificates interface {
	FindBySerial(ctx context.Context, caID uuid.UUID, serials []string) ([]StoredCertificate, error)
}

// ChainDecrypter decrypts the CA chain a configuration stores for bootstrap-certificate validation.
type ChainDecrypter interface {
	DecryptCAChain(ctx context.Context, projectID string, ciphertext []byte) (string, error)
}

// SignInput is a CSR to sign for a target. RenewalOf is set on a reenrollment of a certificate Infisical issued.
type SignInput struct {
	Target    *models.Target
	CSR       string
	RenewalOf *uuid.UUID
}

// Signer issues a certificate through the target's CA and returns its DER, or an error (including the
// pending-approval refusal).
type Signer interface {
	Sign(ctx context.Context, in SignInput) ([]byte, error)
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
	return &models.Target{Kind: models.TargetProfile, ID: profileID, ApplicationID: &appID, ProjectID: profile.ProjectID, CaID: profile.CaID, EnrollmentType: profile.EnrollmentType, Config: binding.Config}, nil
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
	target, err := s.authenticate(ctx, in.Scope, in.Authorization)
	if err != nil {
		return "", err
	}
	operation := "simpleEnroll"
	if in.Reenroll {
		operation = "simpleReenroll"
	}
	if err := s.checkTarget(ctx, target, operation); err != nil {
		return "", err
	}
	sign := SignInput{Target: target, CSR: in.CSR}
	if in.Reenroll {
		renewalOf, err := s.checkReenrollment(ctx, target, in.CSR, in.ClientCert)
		if err != nil {
			return "", err
		}
		sign.RenewalOf = renewalOf
	} else if err := s.checkBootstrap(ctx, target, in.ClientCert); err != nil {
		return "", err
	}
	der, err := s.deps.Signer.Sign(ctx, sign)
	if err != nil {
		return "", err
	}
	return certsOnly([][]byte{der})
}

// CACerts returns the target's CA chain as base64 PKCS#7. The route is unauthenticated, per RFC 7030.
func (s *Service) CACerts(ctx context.Context, scope Scope) (string, error) {
	target, err := s.resolve(ctx, scope)
	if err != nil {
		return "", err
	}
	if err := s.checkTarget(ctx, target, "caCerts"); err != nil {
		return "", err
	}
	ca, err := s.deps.CAs.ActiveCertificate(ctx, *target.CaID)
	if err != nil {
		return "", err
	}
	if ca == nil || ca.ProjectID != target.ProjectID {
		return "", errutil.NotFound("Internal Certificate Authority with ID '%s' not found", *target.CaID)
	}
	certs := [][]byte{ca.Certificate}
	for _, cert := range models.ParsePEMCertificates(ca.ChainPEM) {
		certs = append(certs, cert.Raw)
	}
	return certsOnly(certs)
}

// checkTarget runs the checks both services make before touching the CA, in the TS order: the profile's
// enrollment type and CA, then the plan, then (templates only) that EST is enabled.
func (s *Service) checkTarget(ctx context.Context, target *models.Target, operation string) error {
	if target.Kind == models.TargetProfile {
		if err := target.CheckProfileEnrollment(); err != nil {
			return err
		}
	}
	allowed, err := s.deps.Plans.AllowsEST(ctx, target.ProjectID)
	if err != nil {
		return err
	}
	if !allowed {
		return errutil.BadRequest("Failed to perform EST operation - %s due to plan restriction. Upgrade to the Enterprise plan.", operation)
	}
	if target.Kind == models.TargetTemplate && !target.Config.Enabled() {
		return errutil.BadRequest("EST is disabled")
	}
	return nil
}

func (s *Service) checkBootstrap(ctx context.Context, target *models.Target, clientCert string) error {
	if target.Config.DisableBootstrapValidation() {
		return nil
	}
	chainPEM, err := s.deps.Chains.DecryptCAChain(ctx, target.ProjectID, target.Config.EncryptedCAChain())
	if err != nil {
		return err
	}
	caCerts := models.ParsePEMCertificates(chainPEM)
	if len(caCerts) == 0 {
		return errutil.BadRequest("Failed to parse certificate chain")
	}
	if clientCert == "" {
		if target.Kind == models.TargetTemplate {
			return errutil.BadRequest("Missing client certificate")
		}
		return errutil.Unauthorized("Missing client certificate")
	}
	leaf, err := parseClientCert(clientCert)
	if err != nil {
		return err
	}
	if !models.ChainIsValid(leaf, caCerts) {
		return errutil.BadRequest("Invalid certificate chain")
	}
	return nil
}

// checkReenrollment verifies the client certificate chains to the target's CA and matches the CSR. For a
// profile it returns the stored certificate being renewed, which must not be revoked.
func (s *Service) checkReenrollment(ctx context.Context, target *models.Target, csrPEM, clientCert string) (*uuid.UUID, error) {
	if clientCert == "" {
		return nil, errutil.Unauthorized("Missing client certificate")
	}
	leaf, err := parseClientCert(clientCert)
	if err != nil {
		return nil, err
	}
	versions, err := s.deps.CAs.Certificates(ctx, *target.CaID)
	if err != nil {
		return nil, err
	}
	verified := false
	for _, version := range versions {
		pool := []*x509.Certificate{}
		if caCert, err := x509.ParseCertificate(version.Certificate); err == nil {
			pool = append(pool, caCert)
		}
		pool = append(pool, models.ParsePEMCertificates(version.ChainPEM)...)
		if models.ChainIsValid(leaf, pool) {
			verified = true
			break
		}
	}
	if !verified {
		return nil, errutil.BadRequest("Invalid client certificate: unable to build a valid certificate chain")
	}
	var renewalOf *uuid.UUID
	if target.Kind == models.TargetProfile {
		stored, err := s.deps.Certificates.FindBySerial(ctx, *target.CaID, models.SerialSpellings(leaf.SerialNumber))
		if err != nil {
			return nil, err
		}
		for _, record := range stored {
			if record.Revoked {
				return nil, errutil.Unauthorized("Client certificate has been revoked")
			}
		}
		if len(stored) > 0 {
			first := stored[0]
			if first.Deleted {
				return nil, errutil.Unauthorized("Client certificate with serial number '%s' was deleted and can no longer be re-enrolled. Enroll a new certificate instead.", models.SerialHex(leaf.SerialNumber))
			}
			// A certificate from another profile or application on the same CA re-enrolls as a new certificate.
			if sameID(first.ProfileID, &target.ID) && sameID(first.ApplicationID, target.ApplicationID) {
				renewalOf = &first.ID
			}
		}
	}
	csr, err := parseCSR(csrPEM)
	if err != nil {
		return nil, err
	}
	if err := models.CheckRenewalMatches(csr, leaf); err != nil {
		return nil, err
	}
	return renewalOf, nil
}

func sameID(a, b *uuid.UUID) bool {
	if a == nil || b == nil {
		return a == nil && b == nil
	}
	return *a == *b
}

func parseClientCert(header string) (*x509.Certificate, error) {
	decoded, err := url.PathUnescape(header)
	if err != nil {
		return nil, errutil.BadRequest("Failed to parse client certificate")
	}
	certs := models.ParsePEMCertificates(decoded)
	if len(certs) == 0 {
		return nil, errutil.BadRequest("Failed to parse client certificate")
	}
	return certs[0], nil
}

func parseCSR(csr string) (*x509.CertificateRequest, error) {
	block, _ := pem.Decode([]byte(csr))
	if block == nil {
		return nil, errutil.BadRequest("Invalid CSR format")
	}
	parsed, err := x509.ParseCertificateRequest(block.Bytes)
	if err != nil {
		return nil, errutil.BadRequest("Invalid CSR format")
	}
	return parsed, nil
}

func certsOnly(certs [][]byte) (string, error) {
	der, err := models.CertsOnlyPKCS7(certs)
	if err != nil {
		return "", errutil.InternalServer("Failed to build the PKCS#7 response").WithErrf("est.certsOnly: %w", err)
	}
	return models.Base64Lines(der), nil
}
