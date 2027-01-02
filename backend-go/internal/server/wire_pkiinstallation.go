package server

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	pkiinstallationhandler "github.com/infisical/api/internal/domain/certificates/pkiinstallation/handler"
	pkiinstallationservice "github.com/infisical/api/internal/domain/certificates/pkiinstallation/service"
	pkiinstallationstore "github.com/infisical/api/internal/domain/certificates/pkiinstallation/store"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/queue"
	"github.com/infisical/api/internal/services/kms"
)

func init() {
	var handler *pkiinstallationhandler.Handler
	RegisterDomain(Domain{
		Name: "certificates/pkiinstallation",
		Build: func(ctx context.Context, w *Wiring) error {
			db := w.Infra.DB
			svc := pkiinstallationservice.New(ctx, w.Logger, &pkiinstallationservice.Deps{
				Store:       pkiinstallationstore.NewPostgres(pgtx.PoolConn(db)),
				Permission:  pkiInstallationPermission{w.Services.Platform.Permission},
				Cipher:      pkiInstallationCipher{w.Services.Platform.KMS},
				Connections: pkiInstallationConnections{db},
				Rescans:     pkiInstallationRescans{w},
			})
			handler = pkiinstallationhandler.New(svc, certManagerActiveProject{db}, pkiInstallationAudit{w.Services.Platform.AuditLog})
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/cert-manager/installations", handler.Register)
		},
	})
}

type pkiInstallationPermission struct{ permission *permission.Service }

type pkiInstallationRules struct{ rules *casl.Ability }

func (p pkiInstallationRules) Assert(action pkiinstallationservice.Action, subject string) error {
	return p.rules.Assert(string(action), subject, nil)
}

func (p pkiInstallationPermission) Project(ctx context.Context, actor *auth.Identity, projectID string) (pkiinstallationservice.ProjectPermission, error) {
	result, err := p.permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ProjectID: projectID,
		ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID,
		ActionProjectType: permission.ActionProjectTypeCertificateManager,
	})
	if err != nil {
		return nil, err
	}
	return pkiInstallationRules{result.Permission.Rules}, nil
}

type pkiInstallationCipher struct{ kms *kms.Service }

func (c pkiInstallationCipher) Encrypt(ctx context.Context, projectID string, plaintext []byte) ([]byte, error) {
	pair, err := c.kms.CreateCipherPairWithProjectDataKey(ctx, projectID)
	if err != nil {
		return nil, err
	}
	return pair.Encrypt(plaintext)
}

// pkiInstallationConnections reads the connection summary the installation detail names.
// TODO(port): app-connections. Replace with connectionAccessService.findById once ported.
type pkiInstallationConnections struct{ db pg.DB }

func (c pkiInstallationConnections) FindByID(ctx context.Context, id string) (*pkiinstallationservice.Connection, error) {
	if _, err := uuid.Parse(id); err != nil {
		return nil, nil
	}
	var found pkiinstallationservice.Connection
	err := c.db.Replica().QueryRow(ctx, `SELECT id, name, "orgId" FROM app_connections WHERE id = @id`, pgx.NamedArgs{"id": id}).
		Scan(&found.ID, &found.Name, &found.OrgID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to execute db ops").WithErrf("pkiInstallationConnections.FindByID: %w", err)
	}
	return &found, nil
}

type pkiInstallationRescanJob struct {
	InstallationID uuid.UUID `json:"installationId"`
}

// pkiInstallationRescans queues the single-file rescan TS's pki-discovery-rescan worker runs.
// TODO(port): pki-sync-alerts-discovery. The Go backend has no rescan worker yet.
type pkiInstallationRescans struct{ w *Wiring }

func (r pkiInstallationRescans) Queue(ctx context.Context, installationID uuid.UUID) error {
	return Resolve[queue.Queue](r.w, ProvidedQueue).Enqueue(ctx, queue.QueuePkiDiscoveryRescan, queue.JobPkiDiscoveryRescanInstallation,
		pkiInstallationRescanJob{InstallationID: installationID}, queue.JobOptions{
			JobID:    fmt.Sprintf("pki-installation-rescan-%s-%d", installationID, time.Now().UnixMilli()),
			Attempts: 1,
		})
}

type pkiInstallationAudit struct{ audit *auditlog.Service }

func (a pkiInstallationAudit) Record(ctx context.Context, actor *auth.Identity, event pkiinstallationhandler.AuditEvent) error {
	var ev auditlog.Event
	switch event.Type {
	case pkiinstallationhandler.AuditList:
		ev.Type = auditlog.EventTypeGetPkiInstallations
		ev.Metadata = auditlog.GetPkiInstallationsEventMetadata{Count: event.Count}
	case pkiinstallationhandler.AuditGet:
		ev.Type = auditlog.EventTypeGetPkiInstallation
		ev.Metadata = auditlog.GetPkiInstallationEventMetadata{InstallationID: event.InstallationID, Name: event.Name}
	case pkiinstallationhandler.AuditUpdate:
		ev.Type = auditlog.EventTypeUpdatePkiInstallation
		metadata := auditlog.UpdatePkiInstallationEventMetadata{InstallationID: event.InstallationID, Name: event.Name}
		if event.PasswordChange != "" {
			change := event.PasswordChange
			metadata.KeystorePasswordChange = &change
		}
		ev.Metadata = metadata
	case pkiinstallationhandler.AuditDelete:
		ev.Type = auditlog.EventTypeDeletePkiInstallation
		ev.Metadata = auditlog.DeletePkiInstallationEventMetadata{InstallationID: event.InstallationID, Name: event.Name}
	default:
		return errutil.InternalServer("Failed to record the audit log").WithErrf("pkiInstallationAudit.Record: unknown event %q", event.Type)
	}
	return a.audit.RecordOrFail(ctx, actor, &auditlog.RecordInput{Event: ev, ProjectID: event.ProjectID})
}
