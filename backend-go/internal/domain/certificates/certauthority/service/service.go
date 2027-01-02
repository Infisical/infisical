// Package service holds the internal certificate authority rules: creating root and intermediate CAs,
// their certificates and keys, CRLs and cross-signed certificates.
// Spec: backend/src/services/certificate-authority and backend/src/ee/services/certificate-authority-*.
//
// External CA types share the certificate_authorities row but their provider logic lives behind the
// Providers registry, which the ca-external unit fills.
package service

import (
	"context"
	"log/slog"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certauthority/models"
	"github.com/infisical/api/internal/domain/certificates/certauthority/store"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Stores are the stores one transaction works with.
type Stores struct {
	CAs store.Store
}

// ResourceAction is a PKI resource permission action on a certificate authority.
type ResourceAction string

const (
	ActionRead                   ResourceAction = "read"
	ActionEdit                   ResourceAction = "edit"
	ActionDelete                 ResourceAction = "delete"
	ActionManageDeleteProtection ResourceAction = "manage-delete-protection"
)

// ResourceAccess answers the per-CA access checks of the PKI resource permission model.
type ResourceAccess interface {
	// AssertCA returns a PermissionDenied error unless actor may perform action on the CA.
	AssertCA(ctx context.Context, actor *auth.Identity, projectID string, caID uuid.UUID, caName string, action ResourceAction) error
	// GrantCreator makes actor an admin of the new CA inside the transaction that creates it.
	GrantCreator(ctx context.Context, tx *pgtx.Tx, actor *auth.Identity, projectID string, caID uuid.UUID) error
	// DeleteGrants removes every grant on the CA inside the transaction that deletes it.
	DeleteGrants(ctx context.Context, tx *pgtx.Tx, projectID string, caID uuid.UUID) error
}

// ProjectAction is a Certificate Manager project permission action on the certificate-authorities subject.
type ProjectAction string

const (
	ProjectActionRead   ProjectAction = "read"
	ProjectActionCreate ProjectAction = "create"
)

// ProjectPermission checks the Certificate Manager project permission on the certificate-authorities
// subject. caName fills the name condition; "" checks the action without conditions.
type ProjectPermission interface {
	AssertCA(ctx context.Context, actor *auth.Identity, projectID string, action ProjectAction, caName string) error
	// ReadableCAs asserts Read and returns whether the actor's rules allow reading the CA named name.
	ReadableCAs(ctx context.Context, actor *auth.Identity, projectID string) (func(name string) bool, error)
	// ReadableTemplates returns whether the actor's rules allow reading the certificate template named name.
	ReadableTemplates(ctx context.Context, actor *auth.Identity, projectID string) (func(name string) bool, error)
}

// Projects reads the project facts CA rules need.
type Projects interface {
	// OrgOf returns the project's organization, nil when the project does not exist.
	OrgOf(ctx context.Context, projectID string) (*uuid.UUID, error)
	// IDBySlug returns the ID of the project with the slug in the org, "" when there is none.
	IDBySlug(ctx context.Context, orgID uuid.UUID, slug string) (string, error)
}

// Plan is the subset of an organization's license plan CA rules read.
type Plan interface {
	Has(feature licensemodels.PlanFeature) bool
	Limit(name licensemodels.PlanLimit) *int
	Exceeds(name licensemodels.PlanLimit, used, adding int) bool
}

type Licenses interface {
	Plan(ctx context.Context, orgID uuid.UUID) (Plan, error)
	// InstanceWidePkiQuota reports whether PKI quotas count the whole instance (self-hosted enterprise).
	InstanceWidePkiQuota() bool
}

// Keys seals CA private keys, certificates and CRLs with the project's certificate KMS key.
type Keys interface {
	Encrypt(ctx context.Context, projectID string, plaintext []byte) ([]byte, error)
	Decrypt(ctx context.Context, projectID string, ciphertext []byte) ([]byte, error)
}

// Profiles reports the certificate profiles that issue from a CA.
type Profiles interface {
	// NamesUsingCA returns each profile's slug, or its ID when it has none.
	NamesUsingCA(ctx context.Context, caID uuid.UUID) ([]string, error)
}

// RevokedCertificate is one entry of a CA's CRL.
type RevokedCertificate struct {
	SerialNumber string
	RevokedAt    time.Time
	ReasonCode   int
}

// Revocations lists the certificates a CA revoked, oldest revocation first.
type Revocations interface {
	RevokedBy(ctx context.Context, from pgtx.ReadFrom, caID uuid.UUID) ([]RevokedCertificate, error)
}

// CrlLock keeps one CRL rebuild per CA at a time across pods.
type CrlLock interface {
	// TryLock returns the unlock function, or ok=false when another rebuild holds the lock.
	TryLock(ctx context.Context, caID uuid.UUID) (unlock func(), ok bool, err error)
}

// CrlEvents records the REGENERATE_CA_CRL audit event, attributed to actor or, when nil, to the platform.
type CrlEvents interface {
	CrlRegenerated(ctx context.Context, actor *auth.Identity, ca *models.CA, crl *models.Crl, trigger models.CrlTrigger)
}

type Deps struct {
	Store       store.Store
	Tx          pgtx.Runner[Stores]
	Access      ResourceAccess
	Permission  ProjectPermission
	Projects    Projects
	Licenses    Licenses
	Keys        Keys
	Profiles    Profiles
	Templates   Templates
	Revocations Revocations
	CrlLock     CrlLock
	CrlEvents   CrlEvents
	// SigningConnections checks the app connection of an external signing config.
	SigningConnections SigningConnections
	OcspCache          OcspCache
	OcspCertificates   OcspCertificates
	Providers          *Registry
	// SiteURL is the instance's public URL, used for managed CRL and OCSP endpoints.
	SiteURL string
	Now     func() time.Time
}

type Service struct {
	deps   *Deps
	logger *slog.Logger
	ocsp   *ocspState
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	if deps.Now == nil {
		deps.Now = time.Now
	}
	if deps.Providers == nil {
		deps.Providers = NewRegistry()
	}
	return &Service{deps: deps, logger: logger, ocsp: newOcspState()}
}

func caNotFound(id uuid.UUID) error {
	return errutil.NotFound("Certificate authority with ID '%s' not found. List your organization's certificate authorities with GET /api/v1/cert-manager/ca to find the right ID.", id)
}

func caTypeMismatch(id uuid.UUID, actual models.Type) error {
	kind := "an internal certificate authority"
	if actual != models.TypeInternal {
		kind = "a certificate authority of type '" + string(actual) + "'"
	}
	return errutil.NotFound("Certificate authority with ID '%s' is not %s. List your organization's certificate authorities with GET /api/v1/cert-manager/ca to find the right ID.", id, kind)
}

func projectNotFound(projectID string) error {
	return errutil.NotFound("Project with ID '%s' not found", projectID)
}

// assertInActorOrg hides a CA of another organization behind the same 404 as a missing one.
func (s *Service) assertInActorOrg(ctx context.Context, actor *auth.Identity, ca *models.CA) error {
	orgID, err := s.deps.Projects.OrgOf(ctx, ca.ProjectID())
	if err != nil {
		return err
	}
	if orgID == nil || *orgID != actor.OrgID {
		return caNotFound(ca.ID())
	}
	return nil
}

func (s *Service) plan(ctx context.Context, projectID string) (Plan, uuid.UUID, error) {
	orgID, err := s.deps.Projects.OrgOf(ctx, projectID)
	if err != nil {
		return nil, uuid.Nil, err
	}
	if orgID == nil {
		return nil, uuid.Nil, projectNotFound(projectID)
	}
	plan, err := s.deps.Licenses.Plan(ctx, *orgID)
	return plan, *orgID, err
}

// loadInternal reads the CA and applies the org, type and access checks in the TS order.
// Any action but Read reads the primary, because the check guards a write.
func (s *Service) loadInternal(ctx context.Context, actor *auth.Identity, id uuid.UUID, action ResourceAction) (*models.CA, error) {
	from := pgtx.Primary
	if action == ActionRead {
		from = pgtx.Replica
	}
	ca, err := s.deps.Store.FindByID(ctx, from, id)
	if err != nil {
		return nil, err
	}
	if ca == nil {
		return nil, caNotFound(id)
	}
	if err := s.assertInActorOrg(ctx, actor, ca); err != nil {
		return nil, err
	}
	if !ca.IsInternal() {
		return nil, caTypeMismatch(id, ca.Type())
	}
	if err := s.deps.Access.AssertCA(ctx, actor, ca.ProjectID(), ca.ID(), ca.Name(), action); err != nil {
		return nil, err
	}
	return ca, nil
}
