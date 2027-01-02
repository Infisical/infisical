package server

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/infisical/gocasl"
	"github.com/jackc/pgx/v5"

	legacypkialerthandler "github.com/infisical/api/internal/domain/certificates/legacypkialert/handler"
	legacypkialertservice "github.com/infisical/api/internal/domain/certificates/legacypkialert/service"
	legacypkialertstore "github.com/infisical/api/internal/domain/certificates/legacypkialert/store"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/permission/project"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func init() {
	var handler *legacypkialerthandler.Handler
	RegisterDomain(Domain{
		Name: "certificates/legacypkialert",
		Build: func(ctx context.Context, w *Wiring) error {
			db := w.Infra.DB
			svc := legacypkialertservice.New(ctx, w.Logger, &legacypkialertservice.Deps{
				Store:       legacypkialertstore.NewPostgres(pgtx.PoolConn(db)),
				Permission:  legacyPkiAlertPermission{w.Services.Platform.Permission},
				Collections: pkiCollectionProjects{db},
			})
			handler = legacypkialerthandler.New(svc, certManagerActiveProject{db}, legacyPkiAlertAudit{w.Services.Platform.AuditLog})
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/pki/alerts", handler.Register)
		},
	})
}

type legacyPkiAlertPermission struct{ permission *permission.Service }

func (p legacyPkiAlertPermission) AssertProject(ctx context.Context, actor *auth.Identity, projectID string, action legacypkialertservice.Action) error {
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

// pkiCollectionProjects reads the collection's project directly.
// TODO(port): certificate-policies-profiles. Replace with the PKI collection service once it is ported.
type pkiCollectionProjects struct{ db pg.DB }

func (c pkiCollectionProjects) ProjectOf(ctx context.Context, collectionID uuid.UUID) (*string, error) {
	var projectID string
	err := c.db.Replica().QueryRow(ctx, `SELECT "projectId" FROM pki_collections WHERE id = @id`, pgx.NamedArgs{"id": collectionID}).Scan(&projectID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent collection
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load the PKI collection").WithErrf("pkiCollectionProjects.ProjectOf: %w", err)
	}
	return &projectID, nil
}

type legacyPkiAlertAudit struct{ audit *auditlog.Service }

func (a legacyPkiAlertAudit) Record(ctx context.Context, actor *auth.Identity, event legacypkialerthandler.AuditEvent) error {
	alert := event.Alert
	id := alert.ID.String()
	collectionID := alert.CollectionID.String()
	alertBefore := legacypkialerthandler.AlertBefore(alert)
	expiration := "expiration"
	var ev auditlog.Event
	switch event.Type {
	case legacypkialerthandler.AuditCreate:
		ev.Type = auditlog.EventTypeCreatePkiAlert
		ev.Metadata = auditlog.CreatePkiAlertEventMetadata{
			PkiAlertID: id, PkiCollectionID: &collectionID, Name: alert.Name, AlertBefore: &alertBefore,
			EventType: expiration, RecipientEmails: &alert.RecipientEmails,
		}
	case legacypkialerthandler.AuditUpdate:
		ev.Type = auditlog.EventTypeUpdatePkiAlert
		ev.Metadata = auditlog.UpdatePkiAlertEventMetadata{
			PkiAlertID: id, PkiCollectionID: &collectionID, Name: &alert.Name, AlertBefore: &alertBefore,
			EventType: &expiration, RecipientEmails: &alert.RecipientEmails,
		}
	case legacypkialerthandler.AuditGet:
		ev.Type = auditlog.EventTypeGetPkiAlert
		ev.Metadata = auditlog.GetPkiAlertEventMetadata{PkiAlertID: id}
	case legacypkialerthandler.AuditDelete:
		ev.Type = auditlog.EventTypeDeletePkiAlert
		ev.Metadata = auditlog.DeletePkiAlertEventMetadata{PkiAlertID: id}
	default:
		return errutil.InternalServer("Failed to record the audit log").WithErrf("legacyPkiAlertAudit.Record: unknown event %q", event.Type)
	}
	return a.audit.RecordOrFail(ctx, actor, &auditlog.RecordInput{Event: ev, ProjectID: alert.ProjectID})
}
