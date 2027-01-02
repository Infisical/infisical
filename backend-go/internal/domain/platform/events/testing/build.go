package eventstest

import (
	"context"
	"encoding/json"
	"log/slog"
	"sync"
	"testing"
	"time"

	"github.com/infisical/api/internal/domain/platform/events/models"
	"github.com/infisical/api/internal/domain/platform/events/service"
	"github.com/infisical/api/internal/domain/platform/events/store"
	"github.com/infisical/api/internal/platform/cron"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/queue/queuetest"
)

// Events is the real service on in-memory stores, for testing a consumer
// through real retries: emit through Service, call Service.Drain, and make
// waiting entries due with Store.ElapseBackoff.
type Events struct {
	Service *service.Service
	Store   *FakeStore
	Queue   *queuetest.Fake
	Cron    *FakeCron
	Metrics *FakeMetrics
	Tx      pgtx.Runner[service.Stores]
}

// Options adjust Build; the zero value is a primary general-worker instance.
type Options struct {
	Consumers           []service.Consumer
	IsSecondaryInstance bool
	APIOnly             bool
	Timing              service.Timing
	Logger              *slog.Logger
	// Store replaces the in-memory store the service talks to, e.g. to inject failures. Events.Store stays the fake.
	Store store.Store
}

// Build wires the service and registers the consumers. It does not call Start.
func Build(t *testing.T, opts Options) *Events {
	t.Helper()
	fake := NewFakeStore()
	var outbox store.Store = fake
	if opts.Store != nil {
		outbox = opts.Store
	}
	logger := opts.Logger
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}
	events := &Events{
		Store: fake, Queue: queuetest.New(), Cron: &FakeCron{}, Metrics: &FakeMetrics{},
		Tx: pgtx.NewInMemoryRunner(service.Stores{Outbox: outbox}, fake.Snapshot),
	}
	events.Service = service.New(t.Context(), logger, &service.Deps{
		Store: outbox, Tx: events.Tx, Queue: events.Queue, Cron: events.Cron, Metrics: events.Metrics,
		IsSecondaryInstance: opts.IsSecondaryInstance, GeneralWorkers: !opts.APIOnly, Timing: opts.Timing,
		Now: func() time.Time { return fake.Now() },
	})
	for _, consumer := range opts.Consumers {
		if err := events.Service.RegisterConsumer(consumer); err != nil {
			t.Fatal(err)
		}
	}
	return events
}

// FakeCron records registrations.
type FakeCron struct {
	mu   sync.Mutex
	jobs []cron.Job
}

func (c *FakeCron) Register(job cron.Job) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.jobs = append(c.jobs, job)
	return nil
}

func (c *FakeCron) Jobs() []cron.Job {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]cron.Job(nil), c.jobs...)
}

// Rejection is one RecordRejected call.
type Rejection struct {
	EventType string
	Reason    models.RejectionReason
	Consumer  string
}

// Exhausted is one RecordExhausted call.
type Exhausted struct {
	Consumer string
	Count    int
}

// FakeMetrics records what the outbox reported. On turns telemetry on.
type FakeMetrics struct {
	mu            sync.Mutex
	On            bool
	Rejections    []Rejection
	Lags          []models.Status
	Exhaustions   []Exhausted
	OldestPending [][]store.PendingAge
}

var _ service.Metrics = (*FakeMetrics)(nil)

func (m *FakeMetrics) Enabled() bool { return m.On }

func (m *FakeMetrics) RecordRejected(eventType string, reason models.RejectionReason, consumer string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.Rejections = append(m.Rejections, Rejection{EventType: eventType, Reason: reason, Consumer: consumer})
}

func (m *FakeMetrics) RecordLag(_ string, status models.Status, _ time.Duration) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.Lags = append(m.Lags, status)
}

func (m *FakeMetrics) RecordExhausted(consumer string, count int) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.Exhaustions = append(m.Exhaustions, Exhausted{Consumer: consumer, Count: count})
}

func (m *FakeMetrics) RecordOldestPending(ages []store.PendingAge) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.OldestPending = append(m.OldestPending, ages)
}

// FakeEmitter records emitted events without an outbox, for services whose
// tests only care that an event was emitted. Err, when set, fails every emit
// and records nothing.
type FakeEmitter struct {
	mu     sync.Mutex
	events []models.Input
	Err    error
}

func (e *FakeEmitter) Emit(_ context.Context, events []models.Input) error {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.Err != nil {
		return e.Err
	}
	e.events = append(e.events, events...)
	return nil
}

// EmitIn records the events once the transaction commits, so a rolled back write emits nothing.
func (e *FakeEmitter) EmitIn(ctx context.Context, tx *pgtx.Tx, events []models.Input) error {
	if e.Err != nil {
		return e.Err
	}
	tx.AfterCommit(func(context.Context) {
		e.mu.Lock()
		defer e.mu.Unlock()
		e.events = append(e.events, events...)
	})
	return nil
}

// Events returns what was emitted, in order.
func (e *FakeEmitter) Events() []models.Input {
	e.mu.Lock()
	defer e.mu.Unlock()
	return append([]models.Input(nil), e.events...)
}

// FakeConsumer is a scriptable service.Consumer. The zero value subscribes to
// everything, accepts any data and delivers every event.
type FakeConsumer struct {
	ConsumerName string
	Subscribes   func(eventType string) bool
	Validate     func(eventType string, data json.RawMessage) error
	HandleBatch  func(ctx context.Context, events []service.Event) ([]models.Result, error)

	mu      sync.Mutex
	batches [][]service.Event
}

var _ service.Consumer = (*FakeConsumer)(nil)

func (c *FakeConsumer) Name() string { return c.ConsumerName }

func (c *FakeConsumer) SubscribesTo(eventType string) bool {
	return c.Subscribes == nil || c.Subscribes(eventType)
}

func (c *FakeConsumer) ValidateData(eventType string, data json.RawMessage) error {
	if c.Validate == nil {
		return nil
	}
	return c.Validate(eventType, data)
}

func (c *FakeConsumer) Handle(ctx context.Context, events []service.Event) ([]models.Result, error) {
	c.mu.Lock()
	c.batches = append(c.batches, events)
	c.mu.Unlock()
	if c.HandleBatch != nil {
		return c.HandleBatch(ctx, events)
	}
	results := make([]models.Result, len(events))
	for i, event := range events {
		results[i] = models.Result{EventID: event.ID, Status: models.ResultDelivered}
	}
	return results, nil
}

// Batches returns every batch Handle received.
func (c *FakeConsumer) Batches() [][]service.Event {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([][]service.Event(nil), c.batches...)
}
