package server

import (
	"context"
	"log/slog"

	"github.com/google/uuid"

	notificationshandler "github.com/infisical/api/internal/domain/platform/inappnotifications/handler"
	notificationsservice "github.com/infisical/api/internal/domain/platform/inappnotifications/service"
	notificationsstore "github.com/infisical/api/internal/domain/platform/inappnotifications/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/queue"
)

// InAppNotificationsService is the name other domains Resolve to send notifications
// (*notificationsservice.Service: CreateUserNotifications, PruneExpiredNotifications).
const InAppNotificationsService = "platform/inappnotifications"

func init() {
	var handler *notificationshandler.Handler
	RegisterDomain(Domain{
		Name: InAppNotificationsService,
		Build: func(ctx context.Context, w *Wiring) error {
			svc := notificationsservice.New(ctx, w.Logger, &notificationsservice.Deps{
				Store: notificationsstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Tx: pgtx.NewRunner(w.Infra.DB, func(conn pgtx.Conn) notificationsservice.Stores {
					return notificationsservice.Stores{Notifications: notificationsstore.NewPostgres(conn)}
				}),
				Queue: notificationDeliveryQueue{w.Infra.Queue},
			})
			if w.Infra.Queue != nil {
				queue.RegisterHandler(w.Infra.Queue, userNotificationTask, func(ctx context.Context, job userNotificationJob) error {
					return svc.DeliverUserNotifications(ctx, job.Notifications)
				})
			}
			Provide(w, InAppNotificationsService, svc)
			handler = notificationshandler.New(svc, notificationTelemetry{w.Logger})
			return nil
		},
		Mount: func(w *Wiring) { w.Router.Route("/api/v1/notifications", handler.Register) },
	})
}

// userNotificationJob is the payload of the TS "user-notification" queue.
type userNotificationJob struct {
	Notifications []notificationsservice.CreateInput `json:"notifications"`
}

var userNotificationTask = queue.NewTask[userNotificationJob]("user-notification")

type notificationDeliveryQueue struct{ queue *queue.Service }

func (q notificationDeliveryQueue) Enqueue(ctx context.Context, notifications []notificationsservice.CreateInput) error {
	return queue.Enqueue(ctx, q.queue, userNotificationTask, userNotificationJob{Notifications: notifications})
}

// TODO(port): telemetry. The PostHog recorder is not ported; the NotificationUpdated event is only logged.
type notificationTelemetry struct{ logger *slog.Logger }

func (t notificationTelemetry) NotificationUpdated(ctx context.Context, actor *auth.Identity, notificationID uuid.UUID, isRead bool) {
	t.logger.DebugContext(ctx, "telemetry event not sent: Notification Updated",
		slog.String("organizationId", actor.OrgID.String()), slog.String("notificationId", notificationID.String()), slog.Bool("isRead", isRead))
}
