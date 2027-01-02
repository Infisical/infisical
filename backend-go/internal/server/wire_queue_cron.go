package server

import (
	"context"
	"fmt"
	"log/slog"
	"os"
	"time"

	eventshandler "github.com/infisical/api/internal/domain/platform/events/handler"
	"github.com/infisical/api/internal/domain/platform/events/models"
	eventsservice "github.com/infisical/api/internal/domain/platform/events/service"
	eventsstore "github.com/infisical/api/internal/domain/platform/events/store"
	"github.com/infisical/api/internal/domain/platform/resourcecleanup"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/cron"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/eventbus"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/queue"
	"github.com/infisical/api/internal/platform/redlock"
	"github.com/infisical/api/internal/platform/runmode"
	"github.com/infisical/api/internal/platform/workerheartbeat"
)

// Names of the background infrastructure other domains Resolve.
//
// Register crons and outbox consumers from Mount (not Start): the cron manager
// accepts registrations at any time, but the events service refuses consumers
// once it started.
const (
	ProvidedRunModes = "platform/runmode"  // runmode.Modes
	ProvidedQueue    = "platform/queue"    // queue.Queue
	ProvidedRedlock  = "platform/redlock"  // *redlock.Redlock
	ProvidedCron     = "platform/cron"     // *cron.Manager (a cron.Registrar)
	ProvidedEventBus = "platform/eventbus" // *eventbus.Bus
	ProvidedEvents   = "platform/events"   // *eventsservice.Service (transactional outbox)
	// ProvidedProjectEventsSSE is what the project-events capability provides so
	// POST /api/v1/events/subscribe/project-events can stream: an eventshandler.Subscriber.
	ProvidedProjectEventsSSE = "platform/project-events-sse"
)

func init() {
	var (
		logger    *slog.Logger
		modes     runmode.Modes
		crons     *cron.Manager
		heartbeat *workerheartbeat.Heartbeat
		bus       *eventbus.Bus
		events    *eventsservice.Service
	)
	RegisterDomain(Domain{
		Name: "platform/queue-cron",
		Build: func(ctx context.Context, w *Wiring) error {
			logger = w.Logger
			var err error
			modes, err = runmode.Parse(os.Getenv(runmode.EnvVar))
			if err != nil {
				return err
			}
			cfg := w.Infra.Config
			w.Infra.Queue.SetRunModes(modes)

			locks := redlock.New(w.Infra.Redis, redlock.DefaultSettings())
			cronOptions := cron.Options{SchedulingDisabled: !modes.GeneralWorkers}
			if cfg.IsDevelopmentMode {
				noJitter := time.Duration(0)
				cronOptions.MaxJitter = &noJitter
			}
			crons, err = cron.New(w.Logger, w.Infra.Redis, locks, cronOptions)
			if err != nil {
				return err
			}
			heartbeat = workerheartbeat.New(w.Logger, w.Infra.Redis, workerheartbeat.Intervals{})
			bus = eventbus.New(w.Infra.Redis, w.Logger)
			events = eventsservice.New(ctx, w.Logger, &eventsservice.Deps{
				Store: eventsstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Tx: pgtx.NewRunner(w.Infra.DB, func(conn pgtx.Conn) eventsservice.Stores {
					return eventsservice.Stores{Outbox: eventsstore.NewPostgres(conn)}
				}),
				Queue:               w.Infra.Queue,
				Cron:                crons,
				Metrics:             noEventMetrics{},
				IsSecondaryInstance: cfg.IsSecondaryInstance,
				GeneralWorkers:      modes.GeneralWorkers,
			})

			Provide(w, ProvidedRunModes, modes)
			Provide(w, ProvidedQueue, queue.Queue(w.Infra.Queue))
			Provide(w, ProvidedRedlock, locks)
			Provide(w, ProvidedCron, crons)
			Provide(w, ProvidedEventBus, bus)
			Provide(w, ProvidedEvents, events)
			return nil
		},
		Mount: func(w *Wiring) {
			subscriber, ported := provided[eventshandler.Subscriber](w, ProvidedProjectEventsSSE)
			if !ported {
				// TODO(port): projects — backend/src/ee/services/project-events provides the stream.
				subscriber = projectEventsNotPorted{}
			}
			w.Router.Route("/api/v1/events", eventshandler.New(subscriber).Register)
		},
		Start: func(ctx context.Context, w *Wiring) error {
			if err := bus.Start(ctx); err != nil {
				return err
			}
			if err := events.Start(); err != nil {
				return err
			}
			cleanupConfig := resourcecleanup.Config{
				DevelopmentMode:     w.Infra.Config.DailyResourceCleanUpDevelopmentMode,
				IsSecondaryInstance: w.Infra.Config.IsSecondaryInstance,
			}
			if err := resourcecleanup.Register(ctx, crons, w.Logger, cleanupConfig, resourceCleanupJobs(ctx, w)); err != nil {
				return err
			}
			if modes.GeneralWorkers {
				crons.Start()
				heartbeat.StartReporting(ctx, runmode.GeneralWorkers)
			}
			if modes.API {
				heartbeat.StartMonitoring(runmode.GeneralWorkers)
			}
			return nil
		},
		Stop: func(ctx context.Context) {
			if err := crons.Stop(ctx); err != nil {
				logger.ErrorContext(ctx, "cron manager did not stop cleanly", slog.Any("error", err))
			}
			heartbeat.Stop(ctx)
			events.Stop()
			bus.Close(ctx)
		},
	})
}

// provided is Resolve for a service that may not be ported yet.
func provided[T any](w *Wiring, name string) (T, bool) {
	svc, ok := w.shared[name].(T)
	return svc, ok
}

type projectEventsNotPorted struct{}

func (projectEventsNotPorted) Subscribe(context.Context, *auth.Identity, string, []eventshandler.Registration) (eventshandler.Stream, error) {
	return nil, &errutil.Error{Name: "NotImplemented", Status: 501, Message: "Project event subscriptions are not available on this server yet"}
}

// noEventMetrics stands in until the Go backend has an OpenTelemetry meter.
// TODO(port): telemetry — record the event-outbox instruments.
type noEventMetrics struct{}

func (noEventMetrics) Enabled() bool                                         { return false }
func (noEventMetrics) RecordRejected(string, models.RejectionReason, string) {}
func (noEventMetrics) RecordLag(string, models.Status, time.Duration)        {}
func (noEventMetrics) RecordExhausted(string, int)                           {}
func (noEventMetrics) RecordOldestPending([]eventsstore.PendingAge)          {}

// resourceCleanupJobs assembles each housekeeping cron from operations the
// owning domains Provide under "platform/resourcecleanup/<operation>". A job
// missing any operation is left unscheduled rather than run partially.
// TODO(port): each owning unit provides its operation under the name below.
func resourceCleanupJobs(ctx context.Context, w *Wiring) resourcecleanup.Jobs {
	var jobs resourcecleanup.Jobs

	daily := resourcecleanup.DailyCleanup{}
	if operation(w, "client-secrets", &daily.ClientSecrets) &&
		operation(w, "shared-secrets", &daily.SharedSecrets) &&
		operation(w, "notifications", &daily.Notifications) &&
		operation(w, "key-values", &daily.KeyValues) &&
		operation(w, "scep-transactions", &daily.ScepTransactions) &&
		operation(w, "pam-device-verifications", &daily.DeviceVerifications) &&
		operation(w, "token-revocations", &daily.TokenRevocations) {
		jobs.DailyCleanup = &daily
	}

	versions := resourcecleanup.SecretVersionCleanup{}
	if operation(w, "secret-versions", &versions.SecretVersions) &&
		operation(w, "secret-versions-v2", &versions.SecretVersionsV2) &&
		operation(w, "folder-versions", &versions.FolderVersions) {
		jobs.SecretVersionCleanup = &versions
	}

	notification := resourcecleanup.DailyNotification{}
	if operation(w, "service-tokens", &notification.ServiceTokens) &&
		operation(w, "scim-tokens", &notification.ScimTokens) &&
		operation(w, "invitations", &notification.Invitations) &&
		operation(w, "audit-log-storage", &notification.AuditLogStorage) {
		jobs.DailyNotification = &notification
	}

	frequent := resourcecleanup.FrequentCleanup{}
	if operation(w, "access-tokens", &frequent.AccessTokens) &&
		operation(w, "approvals", &frequent.Approvals) &&
		operation(w, "certificate-requests", &frequent.CertificateRequests) &&
		operation(w, "honey-tokens", &frequent.HoneyTokens) &&
		operation(w, "agent-vault-secrets", &frequent.AgentVaultSecrets) &&
		operation(w, "agent-vault-files", &frequent.AgentVaultFiles) {
		jobs.FrequentCleanup = &frequent
	}

	for name, scheduled := range map[string]bool{
		cron.JobDailyResourceCleanup:      jobs.DailyCleanup != nil,
		cron.JobDailySecretVersionCleanup: jobs.SecretVersionCleanup != nil,
		cron.JobDailyResourceNotification: jobs.DailyNotification != nil,
		cron.JobFrequentResourceCleanup:   jobs.FrequentCleanup != nil,
	} {
		if !scheduled {
			w.Logger.WarnContext(ctx, fmt.Sprintf("cron[%s]: not scheduled, some of its operations are not ported yet", name))
		}
	}
	return jobs
}

func operation[T any](w *Wiring, name string, dst *T) bool {
	svc, ok := provided[T](w, "platform/resourcecleanup/"+name)
	if ok {
		*dst = svc
	}
	return ok
}
