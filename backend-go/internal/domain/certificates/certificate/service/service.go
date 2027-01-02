// Package service holds the certificate inventory use cases: reading a certificate, its body, bundle
// and private key. Access is granted by the project's certificate permissions, or, for a certificate
// in a PKI Application, by the Application's own permissions.
package service

import (
	"context"
	"log/slog"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certificate/models"
	"github.com/infisical/api/internal/domain/certificates/certificate/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/pg/sqlfilter"
)

type Action string

const (
	ActionRead           Action = "read"
	ActionReadPrivateKey Action = "read-private-key"
	ActionEdit           Action = "edit"
	ActionDelete         Action = "delete"
)

// PermissionSubject is what project permission conditions on certificates can match.
type PermissionSubject struct {
	CommonName   string
	AltNames     []string
	SerialNumber string
	FriendlyName string
	Status       string
	Metadata     []models.MetadataEntry
}

// CertificateAbility answers permission questions for one actor in one project.
type CertificateAbility interface {
	Can(action Action, subject PermissionSubject) bool
	// Assert returns the PermissionDenied error, listing the rules that apply, when action is refused.
	Assert(action Action, subject PermissionSubject) error
	// AssertAny refuses an action no rule could allow on any certificate.
	AssertAny(action Action) error
	// ReadFilters are the row conditions of the actor's read rules, for searches filtered in SQL.
	ReadFilters() sqlfilter.PermissionRules
	// IsAdmin reports whether the actor holds the project's admin role.
	IsAdmin() bool
}

type Permission interface {
	// Certificates resolves the actor's certificate-manager permission in the project. It fails when the
	// actor has no access to the project.
	Certificates(ctx context.Context, actor *auth.Identity, projectID string) (CertificateAbility, error)
}

// Applications answers for PKI Applications, which grant certificate access of their own.
type Applications interface {
	CanActOnCertificate(ctx context.Context, actor *auth.Identity, projectID string, applicationID uuid.UUID, action Action) (bool, error)
	Name(ctx context.Context, applicationID uuid.UUID) (*string, error)
	// Find returns the Application, or nil when it does not exist.
	Find(ctx context.Context, applicationID uuid.UUID) (*Application, error)
}

// Application is the part of a PKI Application certificates refer to.
type Application struct {
	ID        uuid.UUID
	Name      string
	ProjectID string
}

// Limits holds the organization's plan caps on certificates.
type Limits interface {
	// AssertCertificatesPerApplication refuses one more live certificate in an Application; count is called
	// only when the organization is capped.
	AssertCertificatesPerApplication(ctx context.Context, orgID uuid.UUID, count func(ctx context.Context) (int, error)) error
}

type Projects interface {
	InOrg(ctx context.Context, projectID string, orgID uuid.UUID) (bool, error)
}

// Crypto decrypts with the project's certificate KMS key.
type Crypto interface {
	Decrypt(ctx context.Context, projectID string, cipherText []byte) ([]byte, error)
}

// CaChains returns the PEM chain of an internal CA certificate, CA certificate first.
type CaChains interface {
	Chain(ctx context.Context, caCertID uuid.UUID) (string, error)
}

// ActorNames names a user or machine identity, for changes recorded before the name was stored.
type ActorNames interface {
	Name(ctx context.Context, actorType, actorID string) (*string, error)
}

type Deps struct {
	Store        store.Store
	Permission   Permission
	Applications Applications
	Projects     Projects
	Crypto       Crypto
	CaChains     CaChains
	ActorNames   ActorNames
	Tx           pgtx.Runner[Stores]
	Syncs        Syncs
	DeletedSyncs DeletedSyncs
	Limits       Limits
}

// Stores are the stores a use case writes in one transaction.
type Stores struct {
	Certificates store.Store
}

// Syncs tells certificate syncs that a certificate in an Application changed, so syncs whose filters
// now match it pick it up.
type Syncs interface {
	ReconcileFilters(ctx context.Context, certID, applicationID uuid.UUID) error
}

type Service struct {
	deps   *Deps
	logger *slog.Logger
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{deps: deps, logger: logger}
}

// Lookup names one certificate by ID, or by serial number within the actor's organization.
type Lookup struct {
	ID           *uuid.UUID
	SerialNumber string
}

func (l Lookup) notFound() error {
	const hint = "Search your organization's certificates with POST /api/v1/cert-manager/certificates/search to find the right one."
	if l.ID == nil && l.SerialNumber != "" {
		return errutil.NotFound("Certificate with serial number '%s' not found. %s", l.SerialNumber, hint)
	}
	id := ""
	if l.ID != nil {
		id = l.ID.String()
	}
	return errutil.NotFound("Certificate with ID '%s' not found. %s", id, hint)
}

func (s *Service) find(ctx context.Context, actor *auth.Identity, l Lookup) (*models.Certificate, error) {
	var cert *models.Certificate
	var err error
	if l.ID != nil {
		cert, err = s.deps.Store.FindByID(ctx, *l.ID)
	} else if l.SerialNumber != "" {
		cert, err = s.deps.Store.FindBySerialNumberInOrg(ctx, actor.OrgID, l.SerialNumber)
	}
	if err != nil {
		return nil, err
	}
	if cert == nil {
		return nil, l.notFound()
	}
	if err := s.assertInActorOrg(ctx, actor, cert, l); err != nil {
		return nil, err
	}
	return cert, nil
}

func (s *Service) assertInActorOrg(ctx context.Context, actor *auth.Identity, cert *models.Certificate, l Lookup) error {
	inOrg, err := s.deps.Projects.InOrg(ctx, cert.ProjectID(), actor.OrgID)
	if err != nil {
		return err
	}
	if !inOrg {
		return l.notFound()
	}
	return nil
}

func (s *Service) permissionSubject(ctx context.Context, cert *models.Certificate, withNameAndStatus bool) (PermissionSubject, error) {
	metadata, err := s.deps.Store.ListMetadata(ctx, cert.ID())
	if err != nil {
		return PermissionSubject{}, err
	}
	subject := PermissionSubject{
		CommonName: cert.CommonName(), AltNames: cert.AltNameList(), SerialNumber: cert.SerialNumber(), Metadata: metadata,
	}
	if withNameAndStatus {
		rec := cert.Record()
		subject.FriendlyName, subject.Status = rec.FriendlyName, string(rec.Status)
	}
	return subject, nil
}

// canViaApplication reports whether the certificate's Application grants the action.
func (s *Service) canViaApplication(ctx context.Context, actor *auth.Identity, cert *models.Certificate, action Action) (bool, error) {
	appID := cert.ApplicationID()
	if appID == nil {
		return false, nil
	}
	return s.deps.Applications.CanActOnCertificate(ctx, actor, cert.ProjectID(), *appID, action)
}

// assertCanRead allows a read granted by the project role, else by the certificate's Application.
func (s *Service) assertCanRead(ctx context.Context, actor *auth.Identity, ability CertificateAbility, cert *models.Certificate, subject PermissionSubject) error {
	if ability.Can(ActionRead, subject) {
		return nil
	}
	allowed, err := s.canViaApplication(ctx, actor, cert, ActionRead)
	if err != nil {
		return err
	}
	if !allowed {
		return ability.Assert(ActionRead, subject)
	}
	return nil
}

func (s *Service) applicationName(ctx context.Context, cert *models.Certificate) (*string, error) {
	appID := cert.ApplicationID()
	if appID == nil {
		return nil, nil
	}
	return s.deps.Applications.Name(ctx, *appID)
}

func trimmed(s string) string { return strings.TrimSpace(s) }
