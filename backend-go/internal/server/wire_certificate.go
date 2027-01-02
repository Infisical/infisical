package server

import (
	"context"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	certhandler "github.com/infisical/api/internal/domain/certificates/certificate/handler"
	certmodels "github.com/infisical/api/internal/domain/certificates/certificate/models"
	certservice "github.com/infisical/api/internal/domain/certificates/certificate/service"
	certstore "github.com/infisical/api/internal/domain/certificates/certificate/store"
	crhandler "github.com/infisical/api/internal/domain/certificates/certrequest/handler"
	crservice "github.com/infisical/api/internal/domain/certificates/certrequest/service"
	crstore "github.com/infisical/api/internal/domain/certificates/certrequest/store"
	kmsservice "github.com/infisical/api/internal/domain/platform/kmscore/service"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	licenseservice "github.com/infisical/api/internal/domain/platform/license/service"
	telemetrymodels "github.com/infisical/api/internal/domain/platform/telemetry/models"
	telemetryservice "github.com/infisical/api/internal/domain/platform/telemetry/service"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/projectid"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/permission/project"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/pg/sqlfilter"
	"github.com/infisical/api/internal/platform/queue"
)

func init() {
	var handler *certhandler.Handler
	var requests *crhandler.Handler
	RegisterDomain(Domain{
		Name: "certificates/certificate",
		Build: func(ctx context.Context, w *Wiring) error {
			db := w.Infra.DB
			crypto := certCrypto{w}
			svc := certservice.New(ctx, w.Logger, &certservice.Deps{
				Store: certstore.NewPostgres(pgtx.PoolConn(db)),
				Tx: pgtx.NewRunner(db, func(c pgtx.Conn) certservice.Stores {
					return certservice.Stores{Certificates: certstore.NewPostgres(c)}
				}),
				Syncs:        certSyncs{w.Infra.Queue},
				Permission:   certPermission{w.Services.Platform.Permission},
				Applications: certApplications{db},
				Projects:     certProjects{db},
				Crypto:       crypto,
				CaChains:     certCaChains{db: db, crypto: crypto},
				ActorNames:   certActorNames{db},
				Limits:       certLimits{w},
				DeletedSyncs: certDeletedSyncs{db: db, queue: w.Infra.Queue, audit: w.Services.Platform.AuditLog, logger: w.Logger},
			})
			Provide(w, "certificates/certificate", svc)
			certManagerProject := projectid.InjectCertManager(certManagerProjects{db}, httpx.NewErrorWriter(w.Logger).Write)
			handler = certhandler.New(svc, w.Services.Platform.AuditLog, certTelemetry{w}, certManagerProject)
			requestSvc := crservice.New(ctx, w.Logger, &crservice.Deps{
				Store:        crstore.NewPostgres(pgtx.PoolConn(db)),
				Permission:   certPermission{w.Services.Platform.Permission},
				Applications: certApplications{db},
				Certificates: svc,
				CAs:          certRequestCAs{db},
				ActorLabels:  certRequestActorLabels{db},
				Jobs:         certRequestJobs{w.Infra.Queue},
			})
			requests = crhandler.New(requestSvc, w.Services.Platform.AuditLog, certManagerProject)
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/cert-manager/certificates", func(r *route.Router) {
				requests.Register(r)
				handler.Register(r)
			})
			w.Router.Route("/api/v1/pki/certificates", handler.RegisterDeprecated)
			w.Router.Route("/api/v3/pki/certificates", handler.RegisterDeprecatedV3)
		},
	})
}

type certPermission struct{ permission *permission.Service }

type certAbility struct {
	rules *casl.Ability
	admin bool
}

func (a certAbility) IsAdmin() bool { return a.admin }

func certFields(s certservice.PermissionSubject) map[string]any {
	fields := map[string]any{"commonName": s.CommonName, "serialNumber": s.SerialNumber}
	if s.AltNames != nil {
		fields["altNames"] = s.AltNames
	}
	if s.FriendlyName != "" {
		fields["friendlyName"] = s.FriendlyName
	}
	if s.Status != "" {
		fields["status"] = s.Status
	}
	metadata := make([]any, len(s.Metadata))
	for i, m := range s.Metadata {
		metadata[i] = map[string]any{"key": m.Key, "value": m.Value}
	}
	fields["metadata"] = metadata
	return fields
}

func (a certAbility) Can(action certservice.Action, s certservice.PermissionSubject) bool {
	return a.rules.Can(string(action), project.SubCertificates, certFields(s))
}

func (a certAbility) Assert(action certservice.Action, s certservice.PermissionSubject) error {
	return a.rules.Assert(string(action), project.SubCertificates, certFields(s))
}

func (a certAbility) AssertAny(action certservice.Action) error {
	return a.rules.Assert(string(action), project.SubCertificates, nil)
}

func (a certAbility) ReadFilters() sqlfilter.PermissionRules {
	filters := a.rules.FiltersFor(string(certservice.ActionRead), project.SubCertificates)
	convert := func(in []casl.FieldFilters) []sqlfilter.PermissionRule {
		out := make([]sqlfilter.PermissionRule, len(in))
		for i, rule := range in {
			out[i] = sqlfilter.PermissionRule{}
			for field, conds := range rule {
				for _, c := range conds {
					out[i][field] = append(out[i][field], sqlfilter.PermissionFilter{Operator: c.Operator, Value: c.Value, IsPattern: c.IsPattern})
				}
			}
		}
		return out
	}
	return sqlfilter.PermissionRules{Allow: convert(filters.Allow), Forbid: convert(filters.Forbid)}
}

func (p certPermission) Certificates(ctx context.Context, actor *auth.Identity, projectID string) (certservice.CertificateAbility, error) {
	result, err := p.permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ProjectID: projectID,
		ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID,
		ActionProjectType: permission.ActionProjectTypeCertificateManager,
	})
	if err != nil {
		return nil, err
	}
	return certAbility{rules: result.Permission.Rules, admin: result.HasRole(project.RoleAdmin)}, nil
}

// TODO(port): pki-applications — Application permissions are not resolved yet, so a certificate in an
// Application is reachable only through the project role (and its private key not at all).
type certApplications struct{ db pg.DB }

func (certApplications) CanActOnCertificate(context.Context, *auth.Identity, string, uuid.UUID, certservice.Action) (bool, error) {
	return false, nil
}

func (a certApplications) Name(ctx context.Context, applicationID uuid.UUID) (*string, error) {
	var name string
	err := a.db.Replica().QueryRow(ctx, `SELECT name FROM pki_applications WHERE id = @id`, pgx.NamedArgs{"id": applicationID}).Scan(&name)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load the application").WithErrf("certApplications.Name(%s): %w", applicationID, err)
	}
	return &name, nil
}

func (a certApplications) Find(ctx context.Context, applicationID uuid.UUID) (*certservice.Application, error) {
	app := certservice.Application{ID: applicationID}
	err := a.db.Primary().QueryRow(ctx, `SELECT name, "projectId" FROM pki_applications WHERE id = @id`,
		pgx.NamedArgs{"id": applicationID}).Scan(&app.Name, &app.ProjectID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load the application").WithErrf("certApplications.Find(%s): %w", applicationID, err)
	}
	return &app, nil
}

type certLimits struct{ w *Wiring }

func (l certLimits) AssertCertificatesPerApplication(ctx context.Context, orgID uuid.UUID, count func(ctx context.Context) (int, error)) error {
	limits := Resolve[*licenseservice.Service](l.w, licenseServiceName).GetResourceLimits(ctx, orgID.String())
	if limits.Max(licensemodels.ResourcePkiCertificatesPerApplication) == nil {
		return nil
	}
	used, err := count(ctx)
	if err != nil {
		return err
	}
	return limits.AssertWithin(licensemodels.ResourcePkiCertificatesPerApplication, used, 1, func(limitMax int) string {
		return fmt.Sprintf("This application already holds the maximum of %d active certificates. Revoke or delete certificates it no longer needs before issuing another.", limitMax)
	})
}

type certProjects struct{ db pg.DB }

func (p certProjects) InOrg(ctx context.Context, projectID string, orgID uuid.UUID) (bool, error) {
	var found bool
	err := p.db.Replica().QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM projects WHERE id = @id AND "orgId" = @orgId)`,
		pgx.NamedArgs{"id": projectID, "orgId": orgID}).Scan(&found)
	if err != nil {
		return false, errutil.DatabaseErr("Failed to load the project").WithErrf("certProjects.InOrg(%s): %w", projectID, err)
	}
	return found, nil
}

type certCrypto struct{ w *Wiring }

func (c certCrypto) Decrypt(ctx context.Context, projectID string, cipherText []byte) ([]byte, error) {
	keyID, err := Resolve[*kmsservice.DataKeys](c.w, KmsCoreDataKeys).ProjectCertificateKmsKeyID(ctx, projectID)
	if err != nil {
		return nil, err
	}
	return Resolve[*kmsservice.KmsKeys](c.w, KmsCoreKeys).Decrypt(ctx, keyID, cipherText)
}

// TODO(port): ca-internal — reads the CA certificate and chain directly until that unit exposes them.
type certCaChains struct {
	db     pg.DB
	crypto certCrypto
}

func (c certCaChains) Chain(ctx context.Context, caCertID uuid.UUID) (string, error) {
	var projectID string
	var sealedCert, sealedChain []byte
	err := c.db.Replica().QueryRow(ctx, `
		SELECT ca."projectId", cac."encryptedCertificate", cac."encryptedCertificateChain"
		FROM certificate_authority_certs cac JOIN certificate_authorities ca ON ca.id = cac."caId"
		WHERE cac.id = @id`, pgx.NamedArgs{"id": caCertID}).Scan(&projectID, &sealedCert, &sealedChain)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", errutil.NotFound("CA certificate with ID '%s' not found", caCertID)
	}
	if err != nil {
		return "", errutil.DatabaseErr("Failed to load the CA certificate").WithErrf("certCaChains.Chain(%s): %w", caCertID, err)
	}
	der, err := c.crypto.Decrypt(ctx, projectID, sealedCert)
	if err != nil {
		return "", err
	}
	caCert, err := x509.ParseCertificate(der)
	if err != nil {
		return "", errutil.InternalServer("Failed to parse CA certificate").WithErrf("certCaChains.Chain(%s): %w", caCertID, err)
	}
	chain, err := c.crypto.Decrypt(ctx, projectID, sealedChain)
	if err != nil {
		return "", err
	}
	caPEM := strings.TrimSpace(string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: caCert.Raw})))
	return strings.TrimSpace(caPEM + "\n" + string(chain)), nil
}

type certActorNames struct{ db pg.DB }

func (a certActorNames) Name(ctx context.Context, actorType, actorID string) (*string, error) {
	var query string
	switch actorType {
	case "user":
		query = `SELECT COALESCE(NULLIF(TRIM(CONCAT_WS(' ', NULLIF("firstName", ''), NULLIF("lastName", ''))), ''), NULLIF(email, ''), username)
			FROM users WHERE id = @id`
	case "identity":
		query = `SELECT name FROM identities WHERE id = @id`
	default:
		return nil, nil
	}
	var name *string
	err := a.db.Replica().QueryRow(ctx, query, pgx.NamedArgs{"id": actorID}).Scan(&name)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load the actor").WithErrf("certActorNames.Name(%s): %w", actorID, err)
	}
	return name, nil
}

type certTelemetry struct{ w *Wiring }

func (t certTelemetry) Record(ctx context.Context, event string, properties map[string]any) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return
	}
	Resolve[*telemetryservice.Service](t.w, telemetryServiceName).Record(ctx, telemetryservice.Event{
		Name: telemetrymodels.Event(event), DistinctID: telemetryservice.DistinctID(actor),
		OrganizationID: actor.OrgID.String(), OrganizationName: actor.OrgName, Properties: properties,
	})
}

type certSyncs struct{ queue *queue.Service }

func (s certSyncs) ReconcileFilters(ctx context.Context, certID, applicationID uuid.UUID) error {
	return s.queue.Enqueue(ctx, queue.QueuePkiSync, queue.JobPkiSyncLinkMatchingCertificates,
		map[string]string{"certificateId": certID.String(), "applicationId": applicationID.String()},
		queue.JobOptions{
			JobID:    fmt.Sprintf("pki-sync-link-%s-%d-%s", certID, time.Now().UnixMilli(), uuid.NewString()[:6]),
			Attempts: 5, Backoff: &queue.Backoff{Type: queue.BackoffExponential, Delay: 3 * time.Second},
		})
}

// TODO(port): certificate-policies-profiles — reads the organization's Certificate Manager projects
// directly until that unit exposes its resolver.
type certManagerProjects struct{ db pg.DB }

func (p certManagerProjects) IsCertManagerProject(ctx context.Context, projectID, orgID string) (bool, error) {
	var found bool
	err := p.db.Replica().QueryRow(ctx,
		`SELECT EXISTS (SELECT 1 FROM projects WHERE id = @id AND "orgId" = @orgId AND type = 'cert-manager')`,
		pgx.NamedArgs{"id": projectID, "orgId": orgID}).Scan(&found)
	if err != nil {
		return false, errutil.DatabaseErr("Failed to load the project").WithErrf("certManagerProjects.IsCertManagerProject(%s): %w", projectID, err)
	}
	return found, nil
}

// Resolve is the organization's only Certificate Manager project, else its default, else "" when it has
// several and no default.
func (p certManagerProjects) Resolve(ctx context.Context, orgID string) (string, error) {
	rows, err := p.db.Replica().Query(ctx, `SELECT id FROM projects WHERE "orgId" = @orgId AND type = 'cert-manager' LIMIT 2`,
		pgx.NamedArgs{"orgId": orgID})
	if err != nil {
		return "", errutil.DatabaseErr("Failed to load the projects").WithErrf("certManagerProjects.Resolve(%s): %w", orgID, err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return "", errutil.DatabaseErr("Failed to load the projects").WithErrf("certManagerProjects.Resolve(%s): %w", orgID, err)
	}
	switch len(ids) {
	case 0:
		return "", errutil.BadRequest("Certificate Manager has not been set up for this organization. Contact your administrator.")
	case 1:
		return ids[0], nil
	}
	var defaultProjectID *string
	err = p.db.Replica().QueryRow(ctx, `SELECT "defaultCertManagerProjectId" FROM organizations WHERE id = @orgId`,
		pgx.NamedArgs{"orgId": orgID}).Scan(&defaultProjectID)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", errutil.BadRequest("Organization not found.")
	}
	if err != nil {
		return "", errutil.DatabaseErr("Failed to load the organization").WithErrf("certManagerProjects.Resolve(%s): %w", orgID, err)
	}
	if defaultProjectID == nil {
		return "", nil
	}
	return *defaultProjectID, nil
}

// TODO(port): certificate-authorities owns the CA tables; this reads the external CA type directly.
type certRequestCAs struct{ db pg.DB }

func (a certRequestCAs) ExternalType(ctx context.Context, caID uuid.UUID) (string, error) {
	var caType string
	err := a.db.Replica().QueryRow(ctx, `SELECT type FROM external_certificate_authorities WHERE "caId" = $1`, caID).Scan(&caType)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", errutil.DatabaseErr("Failed to load certificate authority").WithErrf("certRequestCAs.ExternalType(%s): %w", caID, err)
	}
	return caType, nil
}

// TODO(port): users and identities are owned by the platform units; this reads their names directly.
type certRequestActorLabels struct{ db pg.DB }

func (a certRequestActorLabels) Label(ctx context.Context, actor *auth.Identity) (string, error) {
	var kind, query string
	switch actor.Actor {
	case auth.ActorTypeUser:
		kind = "user"
		query = `SELECT COALESCE(NULLIF(TRIM(CONCAT(COALESCE("firstName", ''), ' ', COALESCE("lastName", ''))), ''), NULLIF(username, ''), email, '')
			FROM users WHERE id = $1`
	case auth.ActorTypeIdentity:
		kind = "identity"
		query = `SELECT COALESCE(name, '') FROM identities WHERE id = $1`
	default:
		return "user", nil
	}
	var name string
	err := a.db.Replica().QueryRow(ctx, query, actor.ActorID).Scan(&name)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return "", errutil.DatabaseErr("Failed to load actor").WithErrf("certRequestActorLabels.Label(%s): %w", actor.ActorID, err)
	}
	if name == "" {
		return kind, nil
	}
	return kind + " " + name, nil
}

type certRequestJobs struct{ queue *queue.Service }

func (j certRequestJobs) StopIssuance(ctx context.Context, requestID uuid.UUID) error {
	return j.queue.StopJobByID(ctx, queue.QueueCertificateIssuance, "certificate-issuance-"+requestID.String())
}

// TODO(port): pki-sync-alerts-discovery owns PKI syncs; this reads them and queues their runs directly.
type certDeletedSyncs struct {
	db     pg.DB
	queue  *queue.Service
	audit  *auditlog.Service
	logger *slog.Logger
}

// CertificateDeleted records the unlink on each sync and queues a run of the auto-sync ones, which remove the
// certificate from their destination. Failures are logged: the delete already committed.
func (s certDeletedSyncs) CertificateDeleted(ctx context.Context, actor *auth.Identity, cert *certmodels.Certificate, syncIDs []uuid.UUID) {
	rows, err := s.db.Primary().Query(ctx, `
		SELECT id, name, "isAutoSyncEnabled", COALESCE(("syncOptions"->>'canRemoveCertificates')::boolean, false)
		FROM pki_syncs WHERE id = ANY(@ids)`, pgx.NamedArgs{"ids": syncIDs})
	if err != nil {
		s.logger.ErrorContext(ctx, "Failed to reconcile PKI syncs after deleting a certificate", "certificateId", cert.ID(), "error", err)
		return
	}
	type syncRow struct {
		ID        uuid.UUID
		Name      string
		AutoSync  bool
		CanRemove bool
	}
	syncs, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (syncRow, error) {
		var r syncRow
		err := row.Scan(&r.ID, &r.Name, &r.AutoSync, &r.CanRemove)
		return r, err
	})
	if err != nil {
		s.logger.ErrorContext(ctx, "Failed to reconcile PKI syncs after deleting a certificate", "certificateId", cert.ID(), "error", err)
		return
	}
	for _, sync := range syncs {
		removed := sync.CanRemove
		s.audit.Record(ctx, actor, &auditlog.RecordInput{ProjectID: cert.ProjectID(), Event: auditlog.Event{
			Type: auditlog.EventTypePkiSyncUnlinkCertificates,
			Metadata: auditlog.PkiSyncUnlinkCertificatesEventMetadata{
				PkiSyncID: sync.ID.String(), Name: sync.Name, Count: 1, RemovedFromDestination: &removed,
				Certificates: []auditlog.PkiSyncUnlinkCertificatesEventMetadataCertificatesItem{{ID: cert.ID().String(), CommonName: cert.CommonName()}},
			},
		}})
	}
	for _, sync := range syncs {
		if !sync.AutoSync {
			continue
		}
		err := s.queue.Enqueue(ctx, queue.QueuePkiSync, queue.JobPkiSyncSyncCertificates, map[string]string{"syncId": sync.ID.String()},
			queue.JobOptions{JobID: uuid.NewString(), Attempts: 5, Backoff: &queue.Backoff{Type: queue.BackoffExponential, Delay: 3 * time.Second}})
		if err != nil {
			s.logger.ErrorContext(ctx, "Failed to queue a PKI sync after deleting a certificate", "pkiSyncId", sync.ID, "error", err)
		}
	}
}
