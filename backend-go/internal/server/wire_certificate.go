package server

import (
	"context"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"strings"

	"github.com/google/uuid"
	"github.com/infisical/gocasl"
	"github.com/jackc/pgx/v5"

	certhandler "github.com/infisical/api/internal/domain/certificates/certificate/handler"
	certservice "github.com/infisical/api/internal/domain/certificates/certificate/service"
	certstore "github.com/infisical/api/internal/domain/certificates/certificate/store"
	kmsservice "github.com/infisical/api/internal/domain/platform/kmscore/service"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/permission/project"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func init() {
	var handler *certhandler.Handler
	RegisterDomain(Domain{
		Name: "certificates/certificate",
		Build: func(ctx context.Context, w *Wiring) error {
			db := w.Infra.DB
			crypto := certCrypto{w}
			svc := certservice.New(ctx, w.Logger, &certservice.Deps{
				Store:        certstore.NewPostgres(pgtx.PoolConn(db)),
				Permission:   certPermission{w.Services.Platform.Permission},
				Applications: certApplications{db},
				Projects:     certProjects{db},
				Crypto:       crypto,
				CaChains:     certCaChains{db: db, crypto: crypto},
				ActorNames:   certActorNames{db},
			})
			Provide(w, "certificates/certificate", svc)
			handler = certhandler.New(svc, certAudit{w.Services.Platform.AuditLog})
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/cert-manager/certificates", handler.Register)
			w.Router.Route("/api/v1/pki/certificates", handler.RegisterDeprecated)
			w.Router.Route("/api/v3/pki/certificates", handler.RegisterDeprecatedV3)
		},
	})
}

type certPermission struct{ permission *permission.Service }

type certAbility struct{ ability *gocasl.Ability }

// Can matches the subject's fields. Metadata conditions are not evaluated: the shared
// CertificateSubject has no metadata field yet.
func (a certAbility) Can(action certservice.Action, s certservice.PermissionSubject) bool {
	return gocasl.Can(a.ability, gocasl.DefineAction[project.CertificateSubject](string(action)), project.CertificateSubject{
		CommonName: s.CommonName, AltNames: strings.Join(s.AltNames, ","), SerialNumber: s.SerialNumber,
		FriendlyName: s.FriendlyName, Status: s.Status,
	})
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
	return certAbility{result.Permission.Ability}, nil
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

type certAudit struct{ audit *auditlog.Service }

func (a certAudit) Record(ctx context.Context, actor *auth.Identity, e certhandler.AuditEvent) error {
	var appID *string
	if e.ApplicationID != nil {
		s := e.ApplicationID.String()
		appID = &s
	}
	id := e.CertID.String()
	var ev auditlog.Event
	switch e.Type {
	case certhandler.AuditGetCert:
		ev.Type = auditlog.EventTypeGetCert
		ev.Metadata = auditlog.GetCertEventMetadata{CertID: id, Cn: e.CommonName, SerialNumber: e.SerialNumber, ApplicationID: appID, ApplicationName: e.ApplicationName}
	case certhandler.AuditGetCertBody:
		ev.Type = auditlog.EventTypeGetCertBody
		ev.Metadata = auditlog.GetCertBodyEventMetadata{CertID: id, Cn: e.CommonName, SerialNumber: e.SerialNumber, ApplicationID: appID, ApplicationName: e.ApplicationName}
	case certhandler.AuditGetCertBundle:
		ev.Type = auditlog.EventTypeGetCertBundle
		ev.Metadata = auditlog.GetCertBundleEventMetadata{CertID: id, Cn: e.CommonName, SerialNumber: e.SerialNumber, ApplicationID: appID, ApplicationName: e.ApplicationName}
	case certhandler.AuditGetCertPrivateKey:
		ev.Type = auditlog.EventTypeGetCertPrivateKey
		ev.Metadata = auditlog.GetCertPrivateKeyEventMetadata{CertID: id, Cn: e.CommonName, SerialNumber: e.SerialNumber, ApplicationID: appID, ApplicationName: e.ApplicationName}
	default:
		return errutil.InternalServer("Failed to record the audit log").WithErrf("certAudit.Record: unknown event %q", e.Type)
	}
	return a.audit.RecordOrFail(ctx, actor, &auditlog.RecordInput{Event: ev, ProjectID: e.ProjectID})
}
