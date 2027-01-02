// Package service is the transactional outbox: Emit writes an event as one
// entry per subscribing consumer (inside the caller's transaction with EmitIn),
// and the delivery half hands due entries to consumers at least once.
// Spec: backend/src/domains/platform/events/ce (services and module.ts).
//
// The TS backend splits this into an emitter service, a delivery service and a
// module that starts them. Here one Service owns the consumer registry both
// halves need; code that only emits depends on a one-method interface of its own.
package service

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/events/models"
	"github.com/infisical/api/internal/domain/platform/events/store"
	"github.com/infisical/api/internal/platform/cron"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/queue"
)

// Queue, job and cron names are frozen: instances of the previous release
// share them, and the rows, during a rolling deploy.
const (
	flushWorkerConcurrency = 10
	staleClaimSweeperCron  = "*/5 * * * *"
	cleanupCron            = "*/15 * * * *"
	cronRunHashTTL         = time.Hour

	CronStaleClaimSweeper = "event-outbox-stale-claim-sweeper"
	CronCleanup           = "event-outbox-cleanup"
)

// Event is what a consumer receives: the CloudEvents 1.0 envelope plus whether
// this is the last attempt.
type Event struct {
	SpecVersion    string
	ID             uuid.UUID
	Source         string
	Type           string
	Time           time.Time
	Data           json.RawMessage
	IsFinalAttempt bool
}

// Consumer receives the events it subscribes to.
type Consumer interface {
	// Name is stored on every entry and is part of the flush job ID, so renaming it orphans in-flight entries.
	Name() string
	// SubscribesTo runs on the request path for every emit: keep it pure and in-memory.
	SubscribesTo(eventType string) bool
	// ValidateData is checked at emit. Tolerate fields the consumer does not
	// use: one event can feed several consumers.
	ValidateData(eventType string, data json.RawMessage) error
	// Handle gets a batch in write order and returns one result per event. An
	// error retries the whole batch, so catch per event (see RunSerially).
	Handle(ctx context.Context, events []Event) ([]models.Result, error)
}

// Metrics reports the outbox's own health, not what consumers do with events.
type Metrics interface {
	Enabled() bool
	RecordRejected(eventType string, reason models.RejectionReason, consumer string)
	RecordLag(consumer string, status models.Status, lag time.Duration)
	RecordExhausted(consumer string, count int)
	RecordOldestPending(ages []store.PendingAge)
}

// Stores is what a transaction of this domain works with.
type Stores struct {
	Outbox store.Store
}

// Timing overrides the delivery intervals; zero fields take the production values. Tests shorten them.
type Timing struct {
	ClaimHeartbeat   time.Duration
	HandleTimeout    time.Duration
	CommitRetryDelay time.Duration
	RelayInterval    time.Duration
	RelayStartJitter time.Duration
}

type Deps struct {
	Store   store.Store
	Tx      pgtx.Runner[Stores]
	Queue   queue.Queue
	Cron    cron.Registrar
	Metrics Metrics
	// IsSecondaryInstance turns the crons and the relay off.
	IsSecondaryInstance bool
	// GeneralWorkers is whether this process runs the general-workers run mode; only then does it relay.
	GeneralWorkers bool
	Timing         Timing
	// Now is the clock; time.Now when nil.
	Now func() time.Time
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
	timing Timing

	mu        sync.RWMutex
	consumers map[string]Consumer
	order     []string
	sealed    bool

	relayStop chan struct{}
	relayDone sync.WaitGroup
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	timing := deps.Timing
	setDefault := func(field *time.Duration, value time.Duration) {
		if *field == 0 {
			*field = value
		}
	}
	setDefault(&timing.ClaimHeartbeat, staleClaimThreshold/4)
	setDefault(&timing.HandleTimeout, 3*staleClaimThreshold)
	setDefault(&timing.CommitRetryDelay, 250*time.Millisecond)
	setDefault(&timing.RelayInterval, 10*time.Second)
	setDefault(&timing.RelayStartJitter, 5*time.Second)
	if deps.Now == nil {
		deps.Now = time.Now
	}
	return &Service{logger: logger, deps: deps, timing: timing, consumers: map[string]Consumer{}}
}

// RegisterConsumer adds a consumer while the server is being wired. Consumers
// are built after the services that emit to them, so they cannot arrive
// through Deps. It fails once Start has run: a late consumer would have missed
// every event emitted before it.
func (s *Service) RegisterConsumer(consumer Consumer) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	name := consumer.Name()
	if s.sealed {
		return fmt.Errorf("Event consumer '%s' was registered after the events module started", name)
	}
	if _, taken := s.consumers[name]; taken {
		return fmt.Errorf("Event consumer already registered under the name '%s'", name)
	}
	s.consumers[name] = consumer
	s.order = append(s.order, name)
	return nil
}

func (s *Service) consumer(name string) Consumer {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.consumers[name]
}

func (s *Service) consumerNames() []string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return append([]string(nil), s.order...)
}

func (s *Service) subscribersOf(eventType string) []Consumer {
	s.mu.RLock()
	defer s.mu.RUnlock()
	var subscribers []Consumer
	for _, name := range s.order {
		if consumer := s.consumers[name]; consumer.SubscribesTo(eventType) {
			subscribers = append(subscribers, consumer)
		}
	}
	return subscribers
}

type flushPayload struct {
	Consumer string `json:"consumer"`
}

// Start seals the registry, starts the flush worker and registers the crons.
// Call it once at boot, after every consumer is registered.
func (s *Service) Start() error {
	s.mu.Lock()
	s.sealed = true
	s.mu.Unlock()

	err := s.deps.Queue.StartWorker(queue.QueueEventOutboxFlush, func(ctx context.Context, job *queue.Job) error {
		var payload flushPayload
		if err := job.Decode(&payload); err != nil {
			return err
		}
		if _, err := s.Drain(ctx, payload.Consumer); err != nil {
			// The job is removed on failure with a single attempt, so this log is the only trace it leaves.
			s.logger.ErrorContext(ctx, fmt.Sprintf("event-outbox: flush worker crashed [consumer=%s]", payload.Consumer), slog.Any("error", err))
			return err
		}
		return nil
	}, queue.WorkerOptions{Concurrency: flushWorkerConcurrency})
	if err != nil {
		return err
	}

	crons := []cron.Job{
		{Name: CronStaleClaimSweeper, Pattern: staleClaimSweeperCron, Handler: s.SweepStaleClaims},
		{Name: CronCleanup, Pattern: cleanupCron, Handler: s.PruneTerminalRows},
	}
	for _, job := range crons {
		job.RunHashTTL = cronRunHashTTL
		job.Disabled = s.deps.IsSecondaryInstance
		if err := s.deps.Cron.Register(job); err != nil {
			return err
		}
	}

	if !s.deps.GeneralWorkers || s.deps.IsSecondaryInstance {
		return nil
	}
	s.startRelay()
	return nil
}

// Stop ends the relay and waits for a tick in progress.
func (s *Service) Stop() {
	s.mu.Lock()
	stop := s.relayStop
	s.relayStop = nil
	s.mu.Unlock()
	if stop != nil {
		close(stop)
	}
	s.relayDone.Wait()
}
