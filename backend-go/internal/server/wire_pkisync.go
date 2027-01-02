package server

import (
	"context"
	"fmt"
	pkisyncmodels "github.com/infisical/api/internal/domain/certificates/pkisync/models"
	alertservice "github.com/infisical/api/internal/domain/platform/alerting/service"
	alertstore "github.com/infisical/api/internal/domain/platform/alerting/store"
	"time"

	"github.com/google/uuid"

	pkisynchandler "github.com/infisical/api/internal/domain/certificates/pkisync/handler"
	pkisyncservice "github.com/infisical/api/internal/domain/certificates/pkisync/service"
	pkisyncstore "github.com/infisical/api/internal/domain/certificates/pkisync/store"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func init() {
	var handler *pkisynchandler.Handler
	RegisterDomain(Domain{
		Name: "certificates/pkisync",
		Build: func(ctx context.Context, w *Wiring) error {
			db := w.Infra.DB
			svc := pkisyncservice.New(ctx, w.Logger, &pkisyncservice.Deps{
				Store: pkisyncstore.NewPostgres(pgtx.PoolConn(db)),
				Tx: pgtx.NewRunner(db, func(c pgtx.Conn) pkisyncservice.Stores {
					return pkisyncservice.Stores{Syncs: pkisyncstore.NewPostgres(c)}
				}),
				Alerts:     pkiSyncAlerts{w},
				Audit:      pkiSyncCertificateAudit{w.Services.Platform.AuditLog},
				Queue:      w.Infra.Queue,
				FilterLock: pkiSyncFilterLock{w.Infra.KeyStore},
				Permission: pkiSyncPermission{w.Services.Platform.Permission, certAppPermission{w, w.Services.Platform.Permission}},
			})
			handler = pkisynchandler.New(svc, certManagerActiveProject{db}, pkiSyncAudit{w.Services.Platform.AuditLog}, w.Infra.Config.FipsEnabled)
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/cert-manager/syncs", handler.RegisterCertManager)
			w.Router.Route("/api/v1/pki/syncs", handler.RegisterDeprecated)
		},
	})
}

type pkiSyncPermission struct {
	permission *permission.Service
	app        certAppPermission
}

type pkiSyncProjectRules struct{ rules *casl.Ability }

func (p pkiSyncProjectRules) Can(action pkisyncservice.Action, subject *pkisyncservice.Subject) bool {
	if subject == nil {
		return p.rules.Can(string(action), "pki-syncs", nil)
	}
	fields := map[string]any{"name": subject.Name}
	if subject.SubscriberName != nil {
		fields["subscriberName"] = *subject.SubscriberName
	}
	return p.rules.Can(string(action), "pki-syncs", fields)
}

func (p pkiSyncPermission) Project(ctx context.Context, actor *auth.Identity, projectID string) (pkisyncservice.ProjectPermission, error) {
	result, err := p.permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ProjectID: projectID,
		ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID,
		ActionProjectType: permission.ActionProjectTypeCertificateManager,
	})
	if err != nil {
		return nil, err
	}
	return pkiSyncProjectRules{result.Permission.Rules}, nil
}

func (p pkiSyncPermission) AllowedOnApplication(ctx context.Context, actor *auth.Identity, projectID string, applicationID uuid.UUID, action pkisyncservice.Action) (bool, error) {
	ability, err := p.app.Ability(ctx, actor, projectID, applicationID)
	if err != nil {
		return false, err
	}
	return ability.Can(string(action), "pki-syncs", nil), nil
}

func (p pkiSyncPermission) CertificateRead(ctx context.Context, actor *auth.Identity, projectID string, applicationID uuid.UUID) (pkisyncservice.CertificateRead, error) {
	ability, err := p.app.Ability(ctx, actor, projectID, applicationID)
	if err != nil {
		return pkisyncservice.CertificateRead{}, err
	}
	if ability.Can("read", "certificates", nil) {
		return pkisyncservice.CertificateRead{Unrestricted: true}, nil
	}
	result, err := p.permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ProjectID: projectID,
		ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID,
		ActionProjectType: permission.ActionProjectTypeCertificateManager,
	})
	if err != nil {
		return pkisyncservice.CertificateRead{}, err
	}
	rules := result.Permission.Rules
	if !rules.Can("read", "certificates", nil) {
		return pkisyncservice.CertificateRead{}, nil
	}
	filters := rules.FiltersFor("read", "certificates")
	return pkisyncservice.CertificateRead{Allowed: true, Filters: &filters}, nil
}

const (
	pkiSyncFilterLockTTL        = 60 * time.Second
	pkiSyncFilterLockRetries    = 20
	pkiSyncFilterLockRetryDelay = 500 * time.Millisecond
)

type pkiSyncFilterLock struct{ keyStore keystore.KeyStore }

func (l pkiSyncFilterLock) Lock(ctx context.Context, syncID uuid.UUID) (func(), error) {
	lock, err := l.keyStore.AcquireLock(ctx, []string{keystore.PrefixPkiSyncFilterLock(syncID.String())}, pkiSyncFilterLockTTL,
		&keystore.LockSettings{RetryCount: pkiSyncFilterLockRetries, RetryDelay: pkiSyncFilterLockRetryDelay})
	if err != nil {
		return nil, fmt.Errorf("%w: %w", pkisyncservice.ErrFilterLockBusy, err)
	}
	return func() { _ = lock.Release(context.WithoutCancel(ctx)) }, nil
}

type pkiSyncCertificateAudit struct{ audit *auditlog.Service }

func (a pkiSyncCertificateAudit) Record(ctx context.Context, actor *auth.Identity, event pkisyncservice.AuditEvent) error {
	sync := event.Sync
	var appID *string
	if sync.ApplicationID != nil {
		id := sync.ApplicationID.String()
		appID = &id
	}
	var ev auditlog.Event
	switch event.Type {
	case pkisyncservice.AuditLinkCertificates:
		certs := make([]auditlog.PkiSyncLinkCertificatesEventMetadataCertificatesItem, 0, len(event.Certificates))
		for _, c := range event.Certificates {
			certs = append(certs, auditlog.PkiSyncLinkCertificatesEventMetadataCertificatesItem{ID: c.ID.String(), CommonName: c.CommonName})
		}
		ev.Type = auditlog.EventTypePkiSyncLinkCertificates
		ev.Metadata = auditlog.PkiSyncLinkCertificatesEventMetadata{
			PkiSyncID: sync.ID.String(), Name: sync.Name, Count: len(certs), Certificates: certs,
			ApplicationID: appID, ApplicationName: event.ApplicationName,
		}
	case pkisyncservice.AuditUnlinkCertificates:
		certs := make([]auditlog.PkiSyncUnlinkCertificatesEventMetadataCertificatesItem, 0, len(event.Certificates))
		for _, c := range event.Certificates {
			certs = append(certs, auditlog.PkiSyncUnlinkCertificatesEventMetadataCertificatesItem{ID: c.ID.String(), CommonName: c.CommonName})
		}
		removed := event.RemovedFromDestination
		ev.Type = auditlog.EventTypePkiSyncUnlinkCertificates
		ev.Metadata = auditlog.PkiSyncUnlinkCertificatesEventMetadata{
			PkiSyncID: sync.ID.String(), Name: sync.Name, Count: len(certs), Certificates: certs, RemovedFromDestination: &removed,
			ApplicationID: appID, ApplicationName: event.ApplicationName,
		}
	case pkisyncservice.AuditUpdate:
		destination, hasFilters := string(sync.Destination), event.HasFilters
		ev.Type = auditlog.EventTypeUpdatePkiSync
		ev.Metadata = auditlog.UpdatePkiSyncEventMetadata{
			PkiSyncID: sync.ID.String(), Name: sync.Name, Destination: &destination, HasFilters: &hasFilters, ApplicationID: appID,
		}
	default:
		return errutil.InternalServer("Failed to record the audit log").WithErrf("pkiSyncCertificateAudit.Record: unknown event %q", event.Type)
	}
	return a.audit.RecordOrFail(ctx, actor, &auditlog.RecordInput{Event: ev, ProjectID: sync.ProjectID})
}

type pkiSyncAudit struct{ audit *auditlog.Service }

func (a pkiSyncAudit) Record(ctx context.Context, actor *auth.Identity, event pkisynchandler.AuditEvent) error {
	var ev auditlog.Event
	appID := optionalID(event.ApplicationID)
	switch event.Type {
	case pkisynchandler.AuditList:
		ev.Type = auditlog.EventTypeGetPkiSyncs
		ev.Metadata = auditlog.GetPkiSyncsEventMetadata{ProjectID: event.ProjectID}
	case pkisynchandler.AuditGet:
		ev.Type = auditlog.EventTypeGetPkiSync
		ev.Metadata = auditlog.GetPkiSyncEventMetadata{
			SyncID: event.SyncID, Destination: event.Destination, ApplicationID: appID, ApplicationName: event.ApplicationName,
		}
	case pkisynchandler.AuditDelete:
		ev.Type = auditlog.EventTypeDeletePkiSync
		ev.Metadata = auditlog.DeletePkiSyncEventMetadata{
			PkiSyncID: event.SyncID, Name: event.Name, Destination: event.Destination, ApplicationID: appID, ApplicationName: event.ApplicationName,
		}
	case pkisynchandler.AuditListCertificates:
		ev.Type = auditlog.EventTypeGetPkiSyncCertificates
		ev.Metadata = auditlog.GetPkiSyncCertificatesEventMetadata{
			SyncID: event.SyncID, Destination: event.Destination, Count: len(event.CertificateIDs), CertificateIDs: event.CertificateIDs,
			ApplicationID: appID, ApplicationName: event.ApplicationName,
		}
	default:
		return errutil.InternalServer("Failed to record the audit log").WithErrf("pkiSyncAudit.Record: unknown event %q", event.Type)
	}
	return a.audit.RecordOrFail(ctx, actor, &auditlog.RecordInput{Event: ev, ProjectID: event.ProjectID})
}

// pkiSyncAlerts reaches the alerting domain inside the sync's transaction.
type pkiSyncAlerts struct{ w *Wiring }

func (a pkiSyncAlerts) ListForUpdate(ctx context.Context, tx *pgtx.Tx, resourceType, projectID string) ([]pkisyncmodels.AlertCondition, error) {
	alerts, err := Resolve[*alertservice.Service](a.w, AlertingServiceName).ListForResourceTypeForUpdate(ctx, tx, resourceType, projectID)
	if err != nil {
		return nil, err
	}
	out := make([]pkisyncmodels.AlertCondition, 0, len(alerts))
	for _, alert := range alerts {
		out = append(out, pkisyncmodels.AlertCondition{ID: alert.ID(), Condition: alert.Record().Condition})
	}
	return out, nil
}

func (a pkiSyncAlerts) DeleteByIDs(ctx context.Context, tx *pgtx.Tx, ids []string) error {
	_, err := Resolve[*alertservice.Service](a.w, AlertingServiceName).DeleteForResources(ctx, tx, alertstore.Selector{IDs: ids})
	return err
}
