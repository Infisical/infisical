package server

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	cahandler "github.com/infisical/api/internal/domain/certificates/certauthority/handler"
	camodels "github.com/infisical/api/internal/domain/certificates/certauthority/models"
	caservice "github.com/infisical/api/internal/domain/certificates/certauthority/service"
	castore "github.com/infisical/api/internal/domain/certificates/certauthority/store"
	appconnmodels "github.com/infisical/api/internal/domain/platform/appconnection/models"
	appconnservice "github.com/infisical/api/internal/domain/platform/appconnection/service"
	kmsservice "github.com/infisical/api/internal/domain/platform/kmscore/service"
	licenseservice "github.com/infisical/api/internal/domain/platform/license/service"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/permission/project"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/redlock"
	"github.com/infisical/gocasl"
)

const certAuthorityServiceName = "certificates/certauthority"

func init() {
	var handler *cahandler.Handler
	RegisterDomain(Domain{
		Name: certAuthorityServiceName,
		Build: func(ctx context.Context, w *Wiring) error {
			db := w.Infra.DB
			perms := caProjectPermission{w.Services.Platform.Permission}
			svc := caservice.New(ctx, w.Logger, &caservice.Deps{
				Store: castore.NewPostgres(pgtx.PoolConn(db)),
				Tx: pgtx.NewRunner(db, func(c pgtx.Conn) caservice.Stores {
					return caservice.Stores{CAs: castore.NewPostgres(c)}
				}),
				Access:             caResourceAccess{perms},
				Permission:         perms,
				Projects:           caProjects{db},
				Licenses:           caLicenses{w},
				Keys:               caKeys{w},
				Profiles:           caProfiles{db},
				Revocations:        caRevocations{db},
				CrlLock:            caCrlLock{w},
				CrlEvents:          caCrlEvents{audit: w.Services.Platform.AuditLog, projects: caProjects{db}},
				SigningConnections: caSigningConnections{w},
				OcspCache:          caOcspCache{w.Infra.KeyStore},
				OcspCertificates:   caOcspCertificates{db},
				Providers:          caservice.NewRegistry(),
				SiteURL:            w.Infra.Config.SiteURL,
				Now:                time.Now,
			})
			Provide(w, certAuthorityServiceName, svc)
			handler = cahandler.New(svc, certManagerActiveProject{db}, caAudit{w.Services.Platform.AuditLog})
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/pki/ca", handler.RegisterLegacy)
			w.Router.Route("/api/v1/pki/ca/internal", handler.RegisterDeprecatedInternal)
			w.Router.Route("/api/v2/pki/ca", handler.RegisterV2)
			w.Router.Route("/api/v1/cert-manager/ca", handler.RegisterGeneric)
			w.Router.Route("/api/v1/cert-manager/crl", handler.RegisterCrl)
			w.Router.Route("/api/v1/cert-manager/ocsp", handler.RegisterOcsp)
		},
	})
}

type caAudit struct{ audit *auditlog.Service }

func (a caAudit) Record(ctx context.Context, actor *auth.Identity, projectID string, event auditlog.Event) {
	a.audit.Record(ctx, actor, &auditlog.RecordInput{ProjectID: projectID, Event: event})
}

type caProjectPermission struct{ permission *permission.Service }

func (p caProjectPermission) ability(ctx context.Context, actor *auth.Identity, projectID string) (*permission.GetProjectPermissionResult, error) {
	return p.permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ProjectID: projectID,
		ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID,
		ActionProjectType: permission.ActionProjectTypeCertificateManager,
	})
}

func (p caProjectPermission) can(ctx context.Context, actor *auth.Identity, projectID string, action gocasl.ActionFor[project.CertificateAuthoritySubject], caName string) error {
	result, err := p.ability(ctx, actor, projectID)
	if err != nil {
		return err
	}
	if !gocasl.Can(result.Permission.Ability, action, project.CertificateAuthoritySubject{Name: caName}) {
		return errutil.Forbidden("You are not allowed to %s on %s", action, project.SubCertificateAuthorities).WithName("PermissionDenied")
	}
	return nil
}

func (p caProjectPermission) AssertCA(ctx context.Context, actor *auth.Identity, projectID string, action caservice.ProjectAction, caName string) error {
	caAction := project.CaActionRead
	if action == caservice.ProjectActionCreate {
		caAction = project.CaActionCreate
	}
	return p.can(ctx, actor, projectID, caAction, caName)
}

func (p caProjectPermission) ReadableCAs(ctx context.Context, actor *auth.Identity, projectID string) (func(string) bool, error) {
	if err := p.can(ctx, actor, projectID, project.CaActionRead, ""); err != nil {
		return nil, err
	}
	result, err := p.ability(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	return func(name string) bool {
		return gocasl.Can(result.Permission.Ability, project.CaActionRead, project.CertificateAuthoritySubject{Name: name})
	}, nil
}

func (p caProjectPermission) ReadableTemplates(ctx context.Context, actor *auth.Identity, projectID string) (func(string) bool, error) {
	result, err := p.ability(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	return func(name string) bool {
		return gocasl.Can(result.Permission.Ability, project.CertTemplateActionRead, project.CertificateTemplateSubject{Name: name})
	}, nil
}

// caResourceAccess checks CA access with the project role until per-resource grants are ported.
// TODO(port): pki-applications owns pki-resource-access (per-CA Viewer/Operator/Admin grants).
type caResourceAccess struct{ perms caProjectPermission }

func (a caResourceAccess) AssertCA(ctx context.Context, actor *auth.Identity, projectID string, _ uuid.UUID, caName string, action caservice.ResourceAction) error {
	caAction := project.CaActionEdit
	switch action {
	case caservice.ActionRead:
		caAction = project.CaActionRead
	case caservice.ActionDelete, caservice.ActionManageDeleteProtection:
		caAction = project.CaActionDelete
	case caservice.ActionEdit:
	}
	return a.perms.can(ctx, actor, projectID, caAction, caName)
}

// GrantCreator and DeleteGrants have no grants to write until pki-resource-access is ported.
// TODO(port): pki-applications.
func (caResourceAccess) GrantCreator(context.Context, *pgtx.Tx, *auth.Identity, string, uuid.UUID) error {
	return nil
}

func (caResourceAccess) DeleteGrants(context.Context, *pgtx.Tx, string, uuid.UUID) error { return nil }

type caProjects struct{ db pg.DB }

func (p caProjects) OrgOf(ctx context.Context, projectID string) (*uuid.UUID, error) {
	var orgID uuid.UUID
	err := p.db.Replica().QueryRow(ctx, `SELECT "orgId" FROM projects WHERE id = @id`, pgx.NamedArgs{"id": projectID}).Scan(&orgID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // missing project
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find project").WithErrf("caProjects.OrgOf: %w", err)
	}
	return &orgID, nil
}

func (p caProjects) IDBySlug(ctx context.Context, orgID uuid.UUID, slug string) (string, error) {
	var id string
	err := p.db.Replica().QueryRow(ctx, `SELECT id FROM projects WHERE "orgId" = @orgId AND slug = @slug`,
		pgx.NamedArgs{"orgId": orgID, "slug": slug}).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", errutil.DatabaseErr("Failed to find project").WithErrf("caProjects.IDBySlug: %w", err)
	}
	return id, nil
}

type caLicenses struct{ w *Wiring }

func (l caLicenses) Plan(ctx context.Context, orgID uuid.UUID) (caservice.Plan, error) {
	return Resolve[*licenseservice.Service](l.w, licenseServiceName).GetPlan(ctx, orgID.String()), nil
}

// InstanceWidePkiQuota counts PKI quotas per organization tree.
// TODO(port): license — self-hosted enterprise counts the whole instance.
func (caLicenses) InstanceWidePkiQuota() bool { return false }

type caKeys struct{ w *Wiring }

func (k caKeys) keyID(ctx context.Context, projectID string) (uuid.UUID, error) {
	return Resolve[*kmsservice.DataKeys](k.w, KmsCoreDataKeys).ProjectCertificateKmsKeyID(ctx, projectID)
}

func (k caKeys) Encrypt(ctx context.Context, projectID string, plaintext []byte) ([]byte, error) {
	id, err := k.keyID(ctx, projectID)
	if err != nil {
		return nil, err
	}
	return Resolve[*kmsservice.KmsKeys](k.w, KmsCoreKeys).Encrypt(ctx, id, plaintext)
}

func (k caKeys) Decrypt(ctx context.Context, projectID string, ciphertext []byte) ([]byte, error) {
	id, err := k.keyID(ctx, projectID)
	if err != nil {
		return nil, err
	}
	return Resolve[*kmsservice.KmsKeys](k.w, KmsCoreKeys).Decrypt(ctx, id, ciphertext)
}

// TODO(port): cert-profiles owns pki_certificate_profiles.
type caProfiles struct{ db pg.DB }

func (p caProfiles) NamesUsingCA(ctx context.Context, caID uuid.UUID) ([]string, error) {
	// Primary: this guards deleting the CA.
	rows, err := p.db.Primary().Query(ctx, `SELECT COALESCE(NULLIF(slug, ''), id::text) FROM pki_certificate_profiles WHERE "caId" = @caId`,
		pgx.NamedArgs{"caId": caID})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find certificate profiles").WithErrf("caProfiles.NamesUsingCA: %w", err)
	}
	names, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find certificate profiles").WithErrf("caProfiles.NamesUsingCA: %w", err)
	}
	return names, nil
}

// TODO(port): certificate-policies-profiles owns certificate_templates.
type caTemplates struct{ db pg.DB }

func (t caTemplates) ListByCA(ctx context.Context, caID uuid.UUID) ([]caservice.CertificateTemplate, error) {
	rows, err := t.db.Replica().Query(ctx, `
		SELECT id, "caId", "pkiCollectionId", name, "commonName", "subjectAlternativeName", ttl, "createdAt", "updatedAt",
			"keyUsages", "extendedKeyUsages"
		FROM certificate_templates WHERE "caId" = @caId`, pgx.NamedArgs{"caId": caID})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list certificate templates").WithErrf("caTemplates.ListByCA: %w", err)
	}
	out, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (caservice.CertificateTemplate, error) {
		var c caservice.CertificateTemplate
		err := row.Scan(&c.ID, &c.CaID, &c.PkiCollectionID, &c.Name, &c.CommonName, &c.SubjectAlternativeName, &c.TTL,
			&c.CreatedAt, &c.UpdatedAt, &c.KeyUsages, &c.ExtendedKeyUsages)
		return c, err
	})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list certificate templates").WithErrf("caTemplates.ListByCA: %w", err)
	}
	return out, nil
}

// TODO(port): certificates owns the certificates table.
type caRevocations struct{ db pg.DB }

func (r caRevocations) RevokedBy(ctx context.Context, from pgtx.ReadFrom, caID uuid.UUID) ([]caservice.RevokedCertificate, error) {
	conn := r.db.Replica()
	if from == pgtx.Primary {
		conn = r.db.Primary()
	}
	rows, err := conn.Query(ctx, `
		SELECT "serialNumber", "revokedAt", COALESCE("revocationReason", 0) FROM certificates
		WHERE "caId" = @caId AND status = 'revoked' AND "revokedAt" IS NOT NULL ORDER BY "revokedAt" ASC`,
		pgx.NamedArgs{"caId": caID})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list revoked certificates").WithErrf("caRevocations.RevokedBy: %w", err)
	}
	out, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (caservice.RevokedCertificate, error) {
		var c caservice.RevokedCertificate
		err := row.Scan(&c.SerialNumber, &c.RevokedAt, &c.ReasonCode)
		return c, err
	})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list revoked certificates").WithErrf("caRevocations.RevokedBy: %w", err)
	}
	return out, nil
}

// caCrlLock keeps one CRL rebuild per CA at a time across pods with the Redis lock TS takes.
type caCrlLock struct{ w *Wiring }

const (
	caCrlRebuildLockTTL   = 4 * time.Minute
	caCrlRebuildLockRetry = 20
)

func (l caCrlLock) TryLock(ctx context.Context, caID uuid.UUID) (func(), bool, error) {
	locks := Resolve[*redlock.Redlock](l.w, ProvidedRedlock)
	settings := redlock.DefaultSettings()
	settings.RetryCount, settings.RetryDelay, settings.RetryJitter = caCrlRebuildLockRetry, 500*time.Millisecond, 100*time.Millisecond
	lock, err := locks.AcquireWith(ctx, []string{"ca-crl-rebuild-lock-" + caID.String()}, caCrlRebuildLockTTL, settings)
	if redlock.IsLockHeldByAnotherOwner(err) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, errutil.InternalServer("Failed to update the CRL because a required service is unavailable. Try again shortly.").WithErrf("caCrlLock.TryLock(%s): %w", caID, err)
	}
	return func() { _ = lock.Release(context.WithoutCancel(ctx)) }, true, nil
}

type caCrlEvents struct {
	audit    *auditlog.Service
	projects caProjects
}

func (e caCrlEvents) CrlRegenerated(ctx context.Context, actor *auth.Identity, ca *camodels.CA, crl *camodels.Crl, trigger camodels.CrlTrigger) {
	orgID, err := e.projects.OrgOf(ctx, ca.ProjectID())
	if err != nil || orgID == nil {
		return
	}
	projectID := ca.ProjectID()
	metadata := auditlog.RegenerateCaCrlEventMetadata{
		CAID: ca.ID().String(), CAName: ca.Name(), CrlID: crl.ID.String(), CrlNumber: int(crl.CrlNumber), Trigger: string(trigger),
	}
	if crl.ThisUpdate != nil {
		metadata.ThisUpdate = crl.ThisUpdate.UTC().Format("2006-01-02T15:04:05.000Z")
	}
	if crl.NextUpdate != nil {
		metadata.NextUpdate = crl.NextUpdate.UTC().Format("2006-01-02T15:04:05.000Z")
	}
	event := auditlog.Event{Type: auditlog.EventTypeRegenerateCaCrl, Metadata: metadata}
	if actor != nil {
		e.audit.Record(ctx, actor, &auditlog.RecordInput{ProjectID: projectID, Event: event})
		return
	}
	_ = e.audit.CreateAuditLog(ctx, &auditlog.CreateAuditLogDTO{
		OrgID: orgID, ProjectID: &projectID, Actor: auditlog.PlatformActor(),
		Event: event,
	})
}

// caSigningConnections checks the app connection behind an external signing config.
type caSigningConnections struct{ w *Wiring }

func (c caSigningConnections) AssertUsable(ctx context.Context, actor *auth.Identity, t camodels.SigningConfigType, connectionID uuid.UUID, projectID string) error {
	var provider appconnmodels.Provider
	switch t {
	case camodels.SigningVenafi:
		provider = appconnmodels.ProviderVenafi
	case camodels.SigningAzureADCS:
		provider = appconnmodels.ProviderAzureADCS
	case camodels.SigningADCS:
		provider = appconnmodels.ProviderADCS
	case camodels.SigningInternal, camodels.SigningManual:
		return nil
	}
	_, err := Resolve[*appconnservice.Service](c.w, AppConnections).ConnectForProject(ctx, actor, connectionID, projectID, provider)
	return err
}

type caOcspCache struct{ ks keystore.KeyStore }

func (c caOcspCache) GetPrimary(ctx context.Context, key string) (string, bool, error) {
	return c.ks.GetItemPrimary(ctx, key)
}

func (c caOcspCache) SetWithExpiry(ctx context.Context, key string, ttl time.Duration, value string) error {
	return c.ks.SetItemWithExpiry(ctx, key, ttl, value)
}

// TODO(port): certificates-core owns the certificates table.
type caOcspCertificates struct{ db pg.DB }

func (c caOcspCertificates) BySerialNumbers(ctx context.Context, caID uuid.UUID, serialNumbers []string) ([]caservice.OcspCertificate, error) {
	rows, err := c.db.Primary().Query(ctx, `
		SELECT "serialNumber", status = 'revoked', "revokedAt", "revocationReason" FROM certificates
		WHERE "caId" = @caId AND "serialNumber" = ANY(@serials)`, pgx.NamedArgs{"caId": caID, "serials": serialNumbers})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to read certificate status").WithErrf("caOcspCertificates: %w", err)
	}
	out, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (caservice.OcspCertificate, error) {
		var c caservice.OcspCertificate
		err := row.Scan(&c.SerialNumber, &c.Revoked, &c.RevokedAt, &c.RevocationReason)
		return c, err
	})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to read certificate status").WithErrf("caOcspCertificates: %w", err)
	}
	return out, nil
}
