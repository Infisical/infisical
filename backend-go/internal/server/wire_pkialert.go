package server

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/infisical/gocasl"
	"github.com/jackc/pgx/v5"

	pkialerthandler "github.com/infisical/api/internal/domain/certificates/pkialert/handler"
	pkialertservice "github.com/infisical/api/internal/domain/certificates/pkialert/service"
	pkialertstore "github.com/infisical/api/internal/domain/certificates/pkialert/store"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/egress"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/permission/project"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const pkiAlertWebhookTimeout = 7 * time.Second

func init() {
	var handler *pkialerthandler.Handler
	RegisterDomain(Domain{
		Name: "certificates/pkialert",
		Build: func(ctx context.Context, w *Wiring) error {
			db := w.Infra.DB
			cfg := w.Infra.Config
			policy := egress.Policy{AllowInternal: cfg.AllowInternalIPConnections || cfg.AlertWebhookAllowInternalIP || cfg.IsDevelopmentMode}
			svc := pkialertservice.New(ctx, w.Logger, &pkialertservice.Deps{
				Store:      pkialertstore.NewPostgres(pgtx.PoolConn(db)),
				Permission: pkiAlertPermission{w.Services.Platform.Permission, certAppPermission{w, w.Services.Platform.Permission}},
				Vault:      hsmCredentialVault{w},
				Projects:   pkiAlertProjects{db},
				Webhooks: pkialertservice.HTTPWebhooks{
					Client: policy.HTTPClient(pkiAlertWebhookTimeout), SiteURL: siteURLOrDefault(cfg.SiteURL),
					MaxRetries: 3, RetryDelay: 3 * time.Second,
				},
			})
			handler = pkialerthandler.New(svc, certManagerActiveProject{db}, pkiAlertAudit{w.Services.Platform.AuditLog})
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/cert-manager/alerts", handler.RegisterV1)
			w.Router.Route("/api/v2/pki/alerts", handler.RegisterV2)
		},
	})
}

func siteURLOrDefault(siteURL string) string {
	if siteURL == "" {
		return "https://app.infisical.com"
	}
	return siteURL
}

type pkiAlertPermission struct {
	permission *permission.Service
	app        certAppPermission
}

func (p pkiAlertPermission) AssertProject(ctx context.Context, actor *auth.Identity, projectID string, action pkialertservice.Action) error {
	result, err := p.permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ProjectID: projectID,
		ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID,
		ActionProjectType: permission.ActionProjectTypeCertificateManager,
	})
	if err != nil {
		return err
	}
	if !gocasl.Can(result.Permission.Ability, gocasl.DefineAction[project.PkiAlertsSubject](string(action)), project.PkiAlertsSubject{}) {
		return errutil.Forbidden("You are not allowed to %s on %s", action, project.SubPkiAlerts).WithName("PermissionDenied")
	}
	return nil
}

func (p pkiAlertPermission) AssertApplication(ctx context.Context, actor *auth.Identity, projectID string, applicationID uuid.UUID, action pkialertservice.Action) error {
	ability, err := p.app.Ability(ctx, actor, projectID, applicationID)
	if err != nil {
		return err
	}
	return ability.Assert(string(action), "pki-alerts", nil)
}

// TODO(port): project / pki-applications. Reads the tables directly until those services expose lookups.
type pkiAlertProjects struct{ db pg.DB }

func (p pkiAlertProjects) OrgID(ctx context.Context, projectID string) (*uuid.UUID, error) {
	var orgID uuid.UUID
	err := p.db.Replica().QueryRow(ctx, `SELECT "orgId" FROM projects WHERE id = @id`, pgx.NamedArgs{"id": projectID}).Scan(&orgID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find project").WithErrf("pkiAlertProjects.OrgID(%s): %w", projectID, err)
	}
	return &orgID, nil
}

func (p pkiAlertProjects) ApplicationName(ctx context.Context, applicationID uuid.UUID) (*string, error) {
	var name string
	err := p.db.Replica().QueryRow(ctx, `SELECT name FROM pki_applications WHERE id = @id`, pgx.NamedArgs{"id": applicationID}).Scan(&name)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find application").WithErrf("pkiAlertProjects.ApplicationName(%s): %w", applicationID, err)
	}
	return &name, nil
}

type pkiAlertAudit struct{ audit *auditlog.Service }

func (a pkiAlertAudit) Record(ctx context.Context, actor *auth.Identity, event pkialerthandler.AuditEvent) error {
	var ev auditlog.Event
	id := event.AlertID.String()
	appID := optionalID(event.ApplicationID)
	switch event.Type {
	case pkialerthandler.AuditGet:
		ev.Type = auditlog.EventTypeGetPkiAlert
		ev.Metadata = auditlog.GetPkiAlertEventMetadata{PkiAlertID: id, ApplicationID: appID, ApplicationName: event.ApplicationName}
	case pkialerthandler.AuditDelete:
		ev.Type = auditlog.EventTypeDeletePkiAlert
		ev.Metadata = auditlog.DeletePkiAlertEventMetadata{PkiAlertID: id, ApplicationID: appID, ApplicationName: event.ApplicationName}
	default:
		return errutil.InternalServer("Failed to record the audit log").WithErrf("pkiAlertAudit.Record: unknown event %q", event.Type)
	}
	return a.audit.RecordOrFail(ctx, actor, &auditlog.RecordInput{Event: ev, ProjectID: event.ProjectID})
}
