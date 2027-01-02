package server

import (
	"context"
	"time"

	eventsmodels "github.com/infisical/api/internal/domain/platform/events/models"
	eventsservice "github.com/infisical/api/internal/domain/platform/events/service"
	gatewayservice "github.com/infisical/api/internal/domain/platform/gateway/service"
	gatewaystore "github.com/infisical/api/internal/domain/platform/gateway/store"
	notificationsmodels "github.com/infisical/api/internal/domain/platform/inappnotifications/models"
	notificationsservice "github.com/infisical/api/internal/domain/platform/inappnotifications/service"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/platform/cron"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/mail"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// The health-alert cron name and schedule are frozen: the previous release registers the same job.
func init() {
	RegisterDomain(Domain{
		Name: "platform/gateway/health",
		Mount: func(w *Wiring) {
			health := gatewayservice.NewHealthService(context.Background(), w.Logger, &gatewayservice.HealthDeps{
				Gateways: gatewaystore.NewPostgresGateways(pgtx.PoolConn(w.Infra.DB)),
				Relays:   gatewaystore.NewPostgresRelays(pgtx.PoolConn(w.Infra.DB)),
				Tx: pgtx.NewRunner(w.Infra.DB, func(c pgtx.Conn) gatewayservice.GatewayStores {
					return gatewayservice.GatewayStores{Gateways: gatewaystore.NewPostgresGateways(c), Locks: gatewaystore.NewPostgresLocks(c)}
				}),
				Events:       gatewayOfflineEvents{Resolve[*eventsservice.Service](w, ProvidedEvents)},
				Admins:       gatewayHealthRecipients{db: w.Infra.DB},
				ServerAdmins: gatewayHealthRecipients{db: w.Infra.DB},
				Notifier:     gatewayHealthNotifier{Resolve[*notificationsservice.Service](w, InAppNotificationsService)},
				Mailer:       Resolve[mail.Mailer](w, Mailer),
			})
			job := cron.Job{
				Name:       cron.JobHealthAlert,
				Pattern:    "*/5 * * * *",
				RunHashTTL: time.Hour,
				Disabled:   w.Infra.Config.IsSecondaryInstance,
				Handler: func(ctx context.Context) error {
					w.Logger.InfoContext(ctx, "cron[health-alert]: health check task started")
					return health.RunHealthChecks(ctx)
				},
			}
			if err := Resolve[*cron.Manager](w, ProvidedCron).Register(job); err != nil {
				panic("server: registering cron " + job.Name + ": " + err.Error())
			}
		},
	})
}

type gatewayOfflineEvents struct{ events *eventsservice.Service }

func (e gatewayOfflineEvents) EmitGatewayOffline(ctx context.Context, tx *pgtx.Tx, event gatewayservice.GatewayOfflineEventData) error {
	return e.events.EmitIn(ctx, tx, []eventsmodels.Input{{ID: event.ID, Type: gatewayservice.GatewayOfflineEvent, Data: event}})
}

type gatewayHealthNotifier struct{ notifications *notificationsservice.Service }

func (n gatewayHealthNotifier) NotifyUsers(ctx context.Context, alerts []gatewayservice.HealthNotification) error {
	inputs := make([]notificationsservice.CreateInput, len(alerts))
	for i, alert := range alerts {
		inputs[i] = notificationsservice.CreateInput{
			UserID: alert.UserID, OrgID: alert.OrgID, Type: notificationsmodels.Type(alert.Kind),
			Title: alert.Title, Body: alert.Body, Link: alert.Link,
		}
	}
	return n.notifications.CreateUserNotifications(ctx, inputs)
}

// gatewayHealthRecipients reads who health alerts reach.
// TODO(port): access-control, user-accounts — use membershipService.listUserRoleAssignmentsInOrgs,
// userService.listUsersByIds and serverAdminService.listServerAdminEmails once ported.
type gatewayHealthRecipients struct{ db pg.DB }

func (r gatewayHealthRecipients) ListNotifiableAdminUserIDs(ctx context.Context, orgID string) ([]string, error) {
	rows, err := r.db.Replica().Query(ctx, `
		SELECT DISTINCT u.id::text FROM memberships m
		JOIN membership_roles mr ON mr."membershipId" = m.id
		JOIN users u ON u.id = m."actorUserId"
		WHERE m.scope = 'organization' AND m."scopeOrgId" = $1 AND m."actorUserId" IS NOT NULL
		  AND m.status IS NOT NULL AND m.status <> 'invited' AND mr.role = 'admin' AND u."isGhost" = false`, orgID)
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list organization admins").WithErrf("gatewayHealthRecipients.ListNotifiableAdminUserIDs(org=%s): %w", orgID, err)
	}
	return pgx.CollectRows(rows, pgx.RowTo[string])
}

func (r gatewayHealthRecipients) ListServerAdminEmails(ctx context.Context) ([]string, error) {
	rows, err := r.db.Replica().Query(ctx, `SELECT email FROM users WHERE "superAdmin" = true AND email IS NOT NULL AND email <> ''`)
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list server admins").WithErrf("gatewayHealthRecipients.ListServerAdminEmails: %w", err)
	}
	return pgx.CollectRows(rows, pgx.RowTo[string])
}
