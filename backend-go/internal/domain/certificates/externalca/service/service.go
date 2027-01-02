// Package service implements external certificate authorities: CAs whose certificates are issued by an
// outside provider (an ACME server, AD CS, AWS Private CA, ...). Infisical stores the provider settings
// and the app connection used to reach it; issuing and renewing happen in the certificate pipeline.
//
// Providers whose Go client is not ported yet can be listed, read and deleted, but creating or
// reconfiguring one returns 501 (see backend-go/port/SCOPE.md).
package service

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/externalca/models"
	"github.com/infisical/api/internal/domain/certificates/externalca/store"
	appconnmodels "github.com/infisical/api/internal/domain/platform/appconnection/models"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// ProjectAction is a Certificate Manager project permission action on certificate authorities.
type ProjectAction string

const (
	ProjectActionRead   ProjectAction = "read"
	ProjectActionCreate ProjectAction = "create"
)

// ResourceAction is a per-CA permission action granted through PKI resource roles.
type ResourceAction string

const (
	ResourceActionEdit                   ResourceAction = "edit"
	ResourceActionDelete                 ResourceAction = "delete"
	ResourceActionManageDeleteProtection ResourceAction = "manage-delete-protection"
)

// ProjectPermission is what this service needs from the project permission engine.
type ProjectPermission interface {
	// AssertCA returns a 403 unless actor may perform action on a CA named name in the project.
	AssertCA(ctx context.Context, actor *auth.Identity, projectID string, action ProjectAction, name string) error
	// ReadableCAs returns a 403 unless actor may read some CAs, and otherwise which names actor may read.
	ReadableCAs(ctx context.Context, actor *auth.Identity, projectID string) (func(name string) bool, error)
}

// ResourcePermission answers per-CA permission checks from the actor's CA resource roles.
type ResourcePermission interface {
	// Allows reads the actor's roles on the CA from the primary, since the check guards a write.
	Allows(ctx context.Context, actor *auth.Identity, projectID string, caID uuid.UUID, action ResourceAction) (bool, error)
}

// Projects resolves the organization a project belongs to; nil for an absent project.
type Projects interface {
	ProjectOrg(ctx context.Context, projectID string) (*uuid.UUID, error)
}

// Plan reads the organization's license.
type Plan interface {
	ForOrg(ctx context.Context, orgID uuid.UUID) (*licensemodels.Plan, error)
	// CountsAcrossInstance reports whether CA limits count every CA on the instance (enterprise self-hosted).
	CountsAcrossInstance() bool
}

// InternalCAs counts internal CAs, which share the CA limit. orgID nil counts the whole instance.
type InternalCAs interface {
	CountInternal(ctx context.Context, orgID *uuid.UUID) (int, error)
}

// Connections is what this service needs from app connections.
type Connections interface {
	// FindSummary returns the connection without checking access; nil when absent.
	FindSummary(ctx context.Context, connectionID uuid.UUID, from pgtx.ReadFrom) (*appconnmodels.Summary, error)
	// ConnectForProject returns the decrypted connection, or an error unless actor may use it from the project.
	ConnectForProject(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID, projectID string, provider appconnmodels.Provider) (*appconnmodels.Revealed, error)
	// Reveal returns the decrypted connection without checking access; nil when absent.
	Reveal(ctx context.Context, connectionID uuid.UUID, from pgtx.ReadFrom) (*appconnmodels.Revealed, error)
}

// PrivateCAs checks an AWS Private CA before a CA is saved against it.
type PrivateCAs interface {
	// AssertActive returns a client-facing error unless the CA exists in the region and is ACTIVE.
	AssertActive(ctx context.Context, conn *appconnmodels.Revealed, arn, region string) error
}

// EnrollmentPages reads an Azure AD CS Web Enrollment server.
type EnrollmentPages interface {
	// TemplatePage returns the advanced request page listing the templates the connection may enroll in.
	TemplatePage(ctx context.Context, conn *appconnmodels.Revealed) (string, error)
}

// Stores are the stores a CA write runs against inside one transaction.
type Stores struct {
	CAs store.Store
}

type Deps struct {
	Store              store.Store
	Tx                 pgtx.Runner[Stores]
	Permission         ProjectPermission
	ResourcePermission ResourcePermission
	Projects           Projects
	Plan               Plan
	InternalCAs        InternalCAs
	Connections        Connections
	PrivateCAs         PrivateCAs
	EnrollmentPages    EnrollmentPages
	// FIPS refuses ACME CAs, which the FIPS build cannot run.
	FIPS bool
	// AllowInternalDNSResolver lets an ACME CA use a private DNS resolver (development mode or
	// ALLOW_INTERNAL_IP_CONNECTIONS).
	AllowInternalDNSResolver bool
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{logger: logger, deps: deps}
}

func caNotFound(id uuid.UUID) error {
	return errutil.NotFound("Certificate authority with ID '%s' not found. List your organization's certificate authorities with GET /api/v1/cert-manager/ca to find the right ID.", id)
}

func typeMismatch(id uuid.UUID, typ models.Type) error {
	return errutil.NotFound("Certificate authority with ID '%s' is not a certificate authority of type '%s'. List your organization's certificate authorities with GET /api/v1/cert-manager/ca to find the right ID.", id, typ)
}

func duplicateName(name string) error {
	return errutil.BadRequest("A certificate authority named '%s' already exists in this organization. Choose a different name.", name)
}

func connectionNotFound(id uuid.UUID, provider appconnmodels.Provider) error {
	return errutil.NotFound("App connection with ID '%s' not found in this organization. Check the ID of the %s connection under App Connections in Certificate Manager and try again.", id, provider.Name())
}

var resourceRoleNeeded = map[ResourceAction]string{
	ResourceActionEdit:                   "Operator or Admin",
	ResourceActionDelete:                 "Admin",
	ResourceActionManageDeleteProtection: "Admin",
}

var resourceActionPhrase = map[ResourceAction]string{
	ResourceActionEdit:                   "change it",
	ResourceActionDelete:                 "delete it",
	ResourceActionManageDeleteProtection: "change its delete protection",
}

// findInActorOrg loads a CA and hides one outside the actor's organization as not found.
func (s *Service) findInActorOrg(ctx context.Context, actor *auth.Identity, id uuid.UUID, primary bool) (*models.CertificateAuthority, error) {
	ca, err := s.deps.Store.FindByID(ctx, id, primary)
	if err != nil {
		return nil, err
	}
	if ca == nil {
		return nil, caNotFound(id)
	}
	orgID, err := s.deps.Projects.ProjectOrg(ctx, ca.ProjectID())
	if err != nil {
		return nil, err
	}
	if orgID == nil || *orgID != actor.OrgID {
		return nil, caNotFound(id)
	}
	return ca, nil
}

func (s *Service) assertResource(ctx context.Context, actor *auth.Identity, ca *models.CertificateAuthority, action ResourceAction) error {
	return s.assertResourceByID(ctx, actor, ca.ProjectID(), ca.ID(), ca.Name(), action)
}

func (s *Service) assertResourceByID(ctx context.Context, actor *auth.Identity, projectID string, caID uuid.UUID, name string, action ResourceAction) error {
	allowed, err := s.deps.ResourcePermission.Allows(ctx, actor, projectID, caID, action)
	if err != nil || allowed {
		return err
	}
	denied := errutil.PermissionDenied(string(action), "certificate-authority", []any{})
	denied.Message = fmt.Sprintf("You need %s access on certificate authority '%s' to %s. An Admin of this certificate authority can grant it under Manage Access, and a Product Admin can use Get admin access to become one.",
		resourceRoleNeeded[action], name, resourceActionPhrase[action])
	return denied
}

// List returns the project's CAs of one type that the actor may read.
func (s *Service) List(ctx context.Context, actor *auth.Identity, projectID string, typ models.Type) ([]*models.CertificateAuthority, error) {
	readable, err := s.deps.Permission.ReadableCAs(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	cas, err := s.deps.Store.ListByProject(ctx, projectID, typ)
	if err != nil {
		return nil, err
	}
	out := make([]*models.CertificateAuthority, 0, len(cas))
	for _, ca := range cas {
		if readable(ca.Name()) {
			out = append(out, ca)
		}
	}
	return out, nil
}

// Get returns one CA, checking that it is of the requested type.
func (s *Service) Get(ctx context.Context, actor *auth.Identity, typ models.Type, id uuid.UUID) (*models.CertificateAuthority, error) {
	ca, err := s.findInActorOrg(ctx, actor, id, false)
	if err != nil {
		return nil, err
	}
	if err := s.deps.Permission.AssertCA(ctx, actor, ca.ProjectID(), ProjectActionRead, ca.Name()); err != nil {
		return nil, err
	}
	if !ca.IsOfType(typ) {
		return nil, typeMismatch(id, typ)
	}
	if err := ca.CheckComplete(); err != nil {
		return nil, errutil.BadRequest("%s", err.Error())
	}
	return ca, nil
}

// Quota is a CA count and the plan's cap (nil when uncapped).
type Quota struct {
	Used  int
	Limit *int
}

// assertCAQuota refuses a new CA once the organization (or instance) reaches its CA limit.
func (s *Service) assertCAQuota(ctx context.Context, plan *licensemodels.Plan, orgID uuid.UUID) error {
	if !plan.IsLimited(licensemodels.LimitCertificateAuthorities) {
		return nil
	}
	scope := &orgID
	across := ""
	if s.deps.Plan.CountsAcrossInstance() {
		scope, across = nil, " across this instance"
	}
	used, err := s.deps.Store.CountCAs(ctx, scope)
	if err != nil {
		return err
	}
	if plan.Exceeds(licensemodels.LimitCertificateAuthorities, used, 1) {
		return errutil.BadRequest("Failed to create certificate authority due to plan limit reached (%d of %d certificate authorities%s). Upgrade plan to add more certificate authorities.",
			used, *plan.Limit(licensemodels.LimitCertificateAuthorities), across)
	}
	return nil
}

// Quotas reports the organization's CA usage against its plan for the project's organization.
func (s *Service) Quotas(ctx context.Context, actor *auth.Identity, projectID string) (all, internal Quota, err error) {
	orgID, err := s.deps.Projects.ProjectOrg(ctx, projectID)
	if err != nil {
		return all, internal, err
	}
	if orgID == nil || *orgID != actor.OrgID {
		return all, internal, errutil.NotFound("Project with ID '%s' not found", projectID)
	}
	plan, err := s.deps.Plan.ForOrg(ctx, *orgID)
	if err != nil {
		return all, internal, err
	}
	scope := orgID
	if s.deps.Plan.CountsAcrossInstance() {
		scope = nil
	}
	if all.Used, err = s.deps.Store.CountCAs(ctx, scope); err != nil {
		return all, internal, err
	}
	if internal.Used, err = s.deps.InternalCAs.CountInternal(ctx, scope); err != nil {
		return all, internal, err
	}
	all.Limit = plan.Limit(licensemodels.LimitCertificateAuthorities)
	internal.Limit = plan.Limit(licensemodels.LimitInternalCertificateAuthorities)
	return all, internal, nil
}

// Configuration is a provider configuration from a request. At most the field matching the CA type is set.
type Configuration struct {
	ACME      *models.ACMEConfig
	AzureADCS *uuid.UUID
	AWSPCA    *models.AWSPCAConfig
}

// CreateInput is a new CA. Exactly the configuration matching Type is set.
type CreateInput struct {
	Type                models.Type
	ProjectID           string
	Name                string
	Status              models.Status
	HasDeleteProtection bool
	Configuration
}

// Create validates the actor's rights and the plan, then saves the CA and makes its creator an admin of it.
func (s *Service) Create(ctx context.Context, actor *auth.Identity, in *CreateInput) (*models.CertificateAuthority, error) {
	if err := s.deps.Permission.AssertCA(ctx, actor, in.ProjectID, ProjectActionCreate, in.Name); err != nil {
		return nil, err
	}
	plan, err := s.deps.Plan.ForOrg(ctx, actor.OrgID)
	if err != nil {
		return nil, err
	}
	if !plan.Allows(licensemodels.ProductCertManager) {
		return nil, errutil.BadRequest("Certificate Manager is not available on your current plan. Please upgrade to continue.")
	}
	if in.Type.NeedsEnterpriseIntegrations() && !plan.Has(licensemodels.FeaturePkiEnterpriseCaIntegrations) {
		return nil, errutil.BadRequest("Failed to connect %s due to plan restriction. Upgrade plan to connect an external certificate authority.", in.Type.DisplayName())
	}
	if err := s.assertCAQuota(ctx, plan, actor.OrgID); err != nil {
		return nil, err
	}

	var connection models.Connection
	var configuration map[string]any
	switch in.Type {
	case models.TypeACME:
		if s.deps.FIPS {
			return nil, errutil.BadRequest("ACME is currently not supported in FIPS mode of operation.").WithName("CryptographyError")
		}
		if err := s.checkACMEConfig(ctx, actor, in.ProjectID, in.ACME); err != nil {
			return nil, err
		}
		connection.DNS = &in.ACME.DNSAppConnectionID
		configuration = in.ACME.Stored()
	case models.TypeAzureADCS:
		if err := s.checkConnection(ctx, actor, in.ProjectID, *in.AzureADCS, appconnmodels.ProviderAzureADCS,
			"App connection with ID '%s' is not an Azure ADCS connection"); err != nil {
			return nil, err
		}
		connection.DNS = in.AzureADCS
		configuration = map[string]any{}
	case models.TypeAWSPCA:
		if err := s.checkPrivateCA(ctx, actor, in.ProjectID, *in.AWSPCA); err != nil {
			return nil, err
		}
		connection.App = &in.AWSPCA.AppConnectionID
		configuration = in.AWSPCA.Stored()
	case models.TypeDigiCert, models.TypeGoDaddy:
		return nil, deferred(in.Type)
	case models.TypeADCS, models.TypeAWSACMPublicCA, models.TypeVenafiTPP, models.TypeGCPCAS, models.TypeZeroSSL:
		return nil, notPorted(in.Type)
	}

	ca, err := models.New(in.ProjectID, in.Name, in.Status, in.HasDeleteProtection, in.Type, connection, configuration)
	if err != nil {
		return nil, errutil.BadRequest("%s", err.Error())
	}
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		if err := st.CAs.Create(ctx, ca); err != nil {
			return err
		}
		return st.CAs.GrantAdmin(ctx, creatorGrant(actor, ca))
	})
	if errors.Is(err, store.ErrDuplicateName) {
		return nil, duplicateName(in.Name)
	}
	if err != nil {
		return nil, err
	}
	return ca, nil
}

func creatorGrant(actor *auth.Identity, ca *models.CertificateAuthority) store.Grant {
	grant := store.Grant{OrgID: actor.OrgID, ProjectID: ca.ProjectID(), CAID: ca.ID()}
	actorID := actor.ActorID
	if actor.Actor == auth.ActorTypeIdentity {
		grant.IdentityID = &actorID
	} else {
		grant.UserID = &actorID
	}
	return grant
}

// deferred refuses providers that port/SCOPE.md defers: their connections have no Go client in this version.
func deferred(typ models.Type) error {
	return errutil.BadRequest("%s is not supported in this version", typ.DisplayName())
}

func notPorted(typ models.Type) error {
	return errutil.NotImplemented("Creating or updating %s certificate authorities is not supported yet.", typ.DisplayName())
}

// checkConnection requires an existing connection of the provider that the actor may use from the project.
func (s *Service) checkConnection(ctx context.Context, actor *auth.Identity, projectID string, id uuid.UUID, provider appconnmodels.Provider, wrongProvider string) error {
	_, err := s.connect(ctx, actor, projectID, id, provider, wrongProvider)
	return err
}

func (s *Service) connect(ctx context.Context, actor *auth.Identity, projectID string, id uuid.UUID, provider appconnmodels.Provider, wrongProvider string) (*appconnmodels.Revealed, error) {
	conn, err := s.deps.Connections.FindSummary(ctx, id, pgtx.Replica)
	if err != nil {
		return nil, err
	}
	if conn == nil {
		return nil, connectionNotFound(id, provider)
	}
	if conn.App != provider {
		return nil, errutil.BadRequest(wrongProvider, id)
	}
	return s.deps.Connections.ConnectForProject(ctx, actor, id, projectID, provider)
}

// checkPrivateCA requires an AWS connection the actor may use and an ACTIVE CA behind it.
func (s *Service) checkPrivateCA(ctx context.Context, actor *auth.Identity, projectID string, cfg models.AWSPCAConfig) error {
	conn, err := s.connect(ctx, actor, projectID, cfg.AppConnectionID, appconnmodels.ProviderAWS,
		"App connection with ID '%s' is not an AWS connection")
	if err != nil {
		return err
	}
	return s.deps.PrivateCAs.AssertActive(ctx, conn, cfg.CertificateAuthorityARN, cfg.Region)
}

// checkACMEConfig validates an ACME configuration and that the actor may use its DNS connection.
func (s *Service) checkACMEConfig(ctx context.Context, actor *auth.Identity, projectID string, cfg *models.ACMEConfig) error {
	provider := dnsConnectionProvider[cfg.DNSProvider]
	conn, err := s.deps.Connections.FindSummary(ctx, cfg.DNSAppConnectionID, pgtx.Replica)
	if err != nil {
		return err
	}
	if conn == nil {
		return connectionNotFound(cfg.DNSAppConnectionID, provider)
	}
	if conn.App != provider {
		return errutil.BadRequest("App connection with ID '%s' must be %s for this DNS provider", cfg.DNSAppConnectionID, provider.Name())
	}
	if err := cfg.ValidateZone(); err != nil {
		return errutil.BadRequest("%s", err.Error())
	}
	if err := cfg.ValidateResolver(s.deps.AllowInternalDNSResolver); err != nil {
		return errutil.BadRequest("%s", err.Error())
	}
	_, err = s.deps.Connections.ConnectForProject(ctx, actor, cfg.DNSAppConnectionID, projectID, provider)
	return err
}

var dnsConnectionProvider = map[models.DNSProvider]appconnmodels.Provider{
	models.DNSRoute53:     appconnmodels.ProviderAWS,
	models.DNSCloudflare:  appconnmodels.ProviderCloudflare,
	models.DNSMadeEasy:    appconnmodels.ProviderDNSMadeEasy,
	models.DNSAzure:       appconnmodels.ProviderAzureDNS,
	models.DNSPowerDNS:    appconnmodels.ProviderPowerDns,
	models.DNSGCPCloudDNS: appconnmodels.ProviderGCP,
	models.DNSUltraDNS:    appconnmodels.ProviderUltraDNS,
	models.DNSRFC2136:     appconnmodels.ProviderRfc2136,
}

// UpdateInput changes a CA. A nil configuration keeps the stored one.
type UpdateInput struct {
	ID      uuid.UUID
	Type    models.Type
	Changes models.Changes
	Configuration
}

// Update applies changes to a CA the actor may edit.
func (s *Service) Update(ctx context.Context, actor *auth.Identity, in *UpdateInput) (*models.CertificateAuthority, error) {
	ca, err := s.findInActorOrg(ctx, actor, in.ID, true)
	if err != nil {
		return nil, err
	}
	if err := s.assertResource(ctx, actor, ca, ResourceActionEdit); err != nil {
		return nil, err
	}
	return s.update(ctx, actor, ca, in)
}

func (s *Service) update(ctx context.Context, actor *auth.Identity, ca *models.CertificateAuthority, in *UpdateInput) (*models.CertificateAuthority, error) {
	if ca.TogglesDeleteProtection(in.Changes) {
		if err := s.assertResource(ctx, actor, ca, ResourceActionManageDeleteProtection); err != nil {
			return nil, err
		}
	}
	if !ca.IsOfType(in.Type) {
		return nil, typeMismatch(ca.ID(), in.Type)
	}

	switch in.Type {
	case models.TypeACME:
		if in.ACME != nil {
			if err := s.checkACMEConfig(ctx, actor, ca.ProjectID(), in.ACME); err != nil {
				return nil, err
			}
			cfg := *in.ACME
			cfg.KeepStoredEABHMACKey(ca.Configuration())
			ca.Reconfigure(models.Connection{DNS: &cfg.DNSAppConnectionID}, cfg.Stored())
		}
	case models.TypeAzureADCS:
		if in.AzureADCS != nil {
			if err := s.checkConnection(ctx, actor, ca.ProjectID(), *in.AzureADCS, appconnmodels.ProviderAzureADCS,
				"App connection with ID '%s' is not an Azure ADCS connection"); err != nil {
				return nil, err
			}
			ca.Reconfigure(models.Connection{DNS: in.AzureADCS}, ca.Configuration())
		}
	case models.TypeAWSPCA:
		if in.AWSPCA != nil {
			if err := s.checkPrivateCA(ctx, actor, ca.ProjectID(), *in.AWSPCA); err != nil {
				return nil, err
			}
			ca.Reconfigure(models.Connection{App: &in.AWSPCA.AppConnectionID}, in.AWSPCA.Stored())
		}
	case models.TypeDigiCert, models.TypeGoDaddy:
		return nil, deferred(in.Type)
	case models.TypeADCS, models.TypeAWSACMPublicCA, models.TypeVenafiTPP, models.TypeGCPCAS, models.TypeZeroSSL:
		return nil, notPorted(in.Type)
	}
	if err := ca.Apply(in.Changes); err != nil {
		return nil, errutil.BadRequest("%s", err.Error())
	}

	err := s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		return st.CAs.Update(ctx, ca)
	})
	if errors.Is(err, store.ErrDuplicateName) {
		return nil, duplicateName(ca.Name())
	}
	if err != nil {
		return nil, err
	}
	return ca, nil
}

// Delete removes a CA the actor may delete, unless it is protected or a certificate profile uses it.
func (s *Service) Delete(ctx context.Context, actor *auth.Identity, typ models.Type, id uuid.UUID) (*models.CertificateAuthority, error) {
	ca, err := s.findInActorOrg(ctx, actor, id, true)
	if err != nil {
		return nil, err
	}
	if err := s.assertResource(ctx, actor, ca, ResourceActionDelete); err != nil {
		return nil, err
	}
	if !ca.IsOfType(typ) {
		return nil, externalCannotBeDeleted()
	}
	return s.delete(ctx, actor, ca)
}

func externalCannotBeDeleted() error {
	return errutil.BadRequest("External certificate authority cannot be deleted")
}

func (s *Service) delete(ctx context.Context, actor *auth.Identity, ca *models.CertificateAuthority) (*models.CertificateAuthority, error) {
	if ca.HasDeleteProtection() {
		return nil, deleteProtected(ca.Name())
	}

	err := s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		if err := st.CAs.LockProjectDeletes(ctx, ca.ProjectID()); err != nil {
			return err
		}
		profiles, err := st.CAs.ProfileNamesUsing(ctx, ca.ID())
		if err != nil {
			return err
		}
		if len(profiles) > 0 {
			return errutil.BadRequest("Cannot delete CA '%s' as it is currently in use by the following certificate profiles: %s. Please remove this CA from these profiles before deleting it.",
				ca.Name(), strings.Join(profiles, ", "))
		}
		deleted, err := st.CAs.DeleteUnprotected(ctx, ca.ID())
		if err != nil {
			return err
		}
		if !deleted {
			return deleteProtected(ca.Name())
		}
		if err := st.CAs.DeleteGrants(ctx, actor.OrgID, ca.ProjectID(), ca.ID()); err != nil {
			return err
		}
		return deleteAlertsLeftWithout(ctx, st, ca.ProjectID(), ca.ID())
	})
	if err != nil {
		return nil, err
	}
	return ca, nil
}

// deleteAlertsLeftWithout removes, in the CA's delete transaction, the CA alerts whose last live CA it was.
// The alerts stay locked until commit, so a concurrent edit of one commits first and its condition decides.
func deleteAlertsLeftWithout(ctx context.Context, st Stores, projectID string, caID uuid.UUID) error {
	alerts, err := st.CAs.ListCAAlertsForUpdate(ctx, projectID)
	if err != nil {
		return err
	}
	naming := models.AlertsNaming(alerts, caID)
	var live []uuid.UUID
	if others := naming.OtherCAIDs(); len(others) > 0 {
		if live, err = st.CAs.LiveCAIDs(ctx, projectID, others); err != nil {
			return err
		}
	}
	return st.CAs.DeleteAlerts(ctx, naming.LeftWithoutCA(live))
}

func deleteProtected(name string) error {
	return errutil.BadRequest("Certificate authority \"%s\" has delete protection enabled. Turn off delete protection on the certificate authority before deleting it.", name)
}

// Editable reports whether the actor holds Admin or Operator on the CA, as editableOnly listings need.
func (s *Service) Editable(ctx context.Context, actor *auth.Identity, projectID string, caID uuid.UUID) (bool, error) {
	return s.deps.ResourcePermission.Allows(ctx, actor, projectID, caID, ResourceActionEdit)
}

// Templates lists the certificate templates an AD CS CA offers. Only Azure AD CS, read over Web Enrollment,
// is ported; an unreadable page yields the fallback templates, as in TS.
func (s *Service) Templates(ctx context.Context, actor *auth.Identity, typ models.Type, id uuid.UUID) (*models.CertificateAuthority, []models.Template, error) {
	ca, err := s.Get(ctx, actor, typ, id)
	if err != nil {
		return nil, nil, err
	}
	if typ != models.TypeAzureADCS {
		return nil, nil, errutil.NotImplemented("Listing %s certificate templates is not supported yet.", typ.DisplayName())
	}
	connectionID := *ca.DNSAppConnectionID()
	conn, err := s.deps.Connections.Reveal(ctx, connectionID, pgtx.Replica)
	if err != nil {
		return nil, nil, err
	}
	if conn == nil {
		return nil, nil, errutil.NotFound("App connection with ID '%s' not found", connectionID)
	}
	page, err := s.deps.EnrollmentPages.TemplatePage(ctx, conn)
	if err != nil {
		s.logger.WarnContext(ctx, "reading Azure AD CS templates failed", slog.String("caId", id.String()), slog.Any("error", err))
		return ca, models.FallbackAzureADCSTemplates(), nil
	}
	return ca, models.ParseAzureADCSTemplates(page), nil
}
