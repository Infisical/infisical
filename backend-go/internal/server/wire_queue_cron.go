package server

import (
	"context"
	"log/slog"
	"os"
	"time"

	eventsmetrics "github.com/infisical/api/internal/domain/platform/events/metrics"
	eventsservice "github.com/infisical/api/internal/domain/platform/events/service"
	eventsstore "github.com/infisical/api/internal/domain/platform/events/store"
	eventshandler "github.com/infisical/api/internal/domain/platform/projectevents/handler"
	projecteventsservice "github.com/infisical/api/internal/domain/platform/projectevents/service"
	"github.com/infisical/api/internal/domain/platform/resourcecleanup"
	"github.com/infisical/api/internal/platform/cron"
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
		streams   *projecteventsservice.Service
		metrics   *eventsmetrics.Otel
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
			metrics, err = eventsmetrics.NewOtel(cfg.OTELTelemetryCollectionEnabled)
			if err != nil {
				return err
			}
			if cfg.OTELTelemetryCollectionEnabled {
				if err := w.Infra.Queue.EnableMetrics(); err != nil {
					return err
				}
			}
			events = eventsservice.New(ctx, w.Logger, &eventsservice.Deps{
				Store: eventsstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Tx: pgtx.NewRunner(w.Infra.DB, func(conn pgtx.Conn) eventsservice.Stores {
					return eventsservice.Stores{Outbox: eventsstore.NewPostgres(conn)}
				}),
				Queue:               w.Infra.Queue,
				Cron:                crons,
				Metrics:             metrics,
				IsSecondaryInstance: cfg.IsSecondaryInstance,
				GeneralWorkers:      modes.GeneralWorkers,
			})

			streams = newProjectEvents(ctx, w, bus)

			Provide(w, ProvidedRunModes, modes)
			Provide(w, ProvidedQueue, queue.Queue(w.Infra.Queue))
			Provide(w, ProvidedRedlock, locks)
			Provide(w, ProvidedCron, crons)
			Provide(w, ProvidedEventBus, bus)
			Provide(w, ProvidedEvents, events)
			return nil
		},
		Mount: func(w *Wiring) {
			// The projects unit owns the TS project-events service; its port replaces this one by providing a subscriber.
			subscriber, ported := provided[eventshandler.Subscriber](w, ProvidedProjectEventsSSE)
			if !ported {
				subscriber = projectEventStreams{streams}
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
			if modes.GeneralWorkers && !w.Infra.Config.IsSecondaryInstance {
				if err := metrics.RegisterOldestPendingGauge(); err != nil {
					return err
				}
			}
			streams.Start(ctx)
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
			streams.Stop()
			events.Stop()
			if err := metrics.Close(); err != nil {
				logger.ErrorContext(ctx, "event outbox gauge did not unregister", slog.Any("error", err))
			}
			bus.Close(ctx)
		},
	})
}

// provided is Resolve for a service that may not be ported yet.
func provided[T any](w *Wiring, name string) (T, bool) {
	svc, ok := w.shared[name].(T)
	return svc, ok
}

// resourceCleanupJobs fills each housekeeping cron with the operations the
// owning domains Provide under "platform/resourcecleanup/<operation>", typed as
// the resourcecleanup interface of that field. An operation nobody provides is skipped.
// TODO(port): each owning unit provides its operation under the name below.
func resourceCleanupJobs(ctx context.Context, w *Wiring) *resourcecleanup.Jobs {
	jobs := &resourcecleanup.Jobs{}
	unported := []string{}
	for _, ported := range []struct {
		name  string
		found bool
	}{
		{"client-secrets", operation(w, "client-secrets", &jobs.DailyCleanup.ClientSecrets)},
		{"shared-secrets", operation(w, "shared-secrets", &jobs.DailyCleanup.SharedSecrets)},
		{"notifications", operation(w, "notifications", &jobs.DailyCleanup.Notifications)},
		{"key-values", operation(w, "key-values", &jobs.DailyCleanup.KeyValues)},
		{"scep-transactions", operation(w, "scep-transactions", &jobs.DailyCleanup.ScepTransactions)},
		{"pam-device-verifications", operation(w, "pam-device-verifications", &jobs.DailyCleanup.DeviceVerifications)},
		{"token-revocations", operation(w, "token-revocations", &jobs.DailyCleanup.TokenRevocations)},

		{"secret-versions", operation(w, "secret-versions", &jobs.SecretVersionCleanup.SecretVersions)},
		{"secret-versions-v2", operation(w, "secret-versions-v2", &jobs.SecretVersionCleanup.SecretVersionsV2)},
		{"folder-versions", operation(w, "folder-versions", &jobs.SecretVersionCleanup.FolderVersions)},

		{"service-tokens", operation(w, "service-tokens", &jobs.DailyNotification.ServiceTokens)},
		{"scim-tokens", operation(w, "scim-tokens", &jobs.DailyNotification.ScimTokens)},
		{"invitations", operation(w, "invitations", &jobs.DailyNotification.Invitations)},
		{"audit-log-storage", operation(w, "audit-log-storage", &jobs.DailyNotification.AuditLogStorage)},

		{"access-tokens", operation(w, "access-tokens", &jobs.FrequentCleanup.AccessTokens)},
		{"approvals", operation(w, "approvals", &jobs.FrequentCleanup.Approvals)},
		{"certificate-requests", operation(w, "certificate-requests", &jobs.FrequentCleanup.CertificateRequests)},
		{"honey-tokens", operation(w, "honey-tokens", &jobs.FrequentCleanup.HoneyTokens)},
		{"agent-vault-secrets", operation(w, "agent-vault-secrets", &jobs.FrequentCleanup.AgentVaultSecrets)},
		{"agent-vault-files", operation(w, "agent-vault-files", &jobs.FrequentCleanup.AgentVaultFiles)},
	} {
		if !ported.found {
			unported = append(unported, ported.name)
		}
	}
	if len(unported) > 0 {
		w.Logger.WarnContext(ctx, "resource cleanup crons skip operations that are not ported yet", slog.Any("operations", unported))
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
