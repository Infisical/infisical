package queue

import (
	"context"
	"errors"
	"log/slog"
	"net"
	"time"

	"github.com/hibiken/asynq"
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/metric"

	"github.com/infisical/api/internal/platform/errutil"
)

// meterName is the meter the TypeScript backend records under, so dashboards
// see one set of instruments from both backends.
const meterName = "InfisicalCore"

// jobMetrics are the per-job instruments. They come from the global meter
// provider, which drops measurements until telemetry installs an exporter.
type jobMetrics struct {
	jobs     metric.Int64Counter
	duration metric.Float64Histogram
	wait     metric.Float64Histogram
	failures metric.Int64Counter
}

func newJobMetrics() (*jobMetrics, error) {
	meter := otel.Meter(meterName)
	jobs, err := meter.Int64Counter("infisical.queue.job.count",
		metric.WithDescription("Queue jobs processed by outcome (completed or failed)"), metric.WithUnit("{job}"))
	if err != nil {
		return nil, err
	}
	duration, err := meter.Float64Histogram("infisical.queue.job.duration",
		metric.WithDescription("Queue job processing duration (worker pickup to completion)."), metric.WithUnit("s"))
	if err != nil {
		return nil, err
	}
	wait, err := meter.Float64Histogram("infisical.queue.job.wait",
		metric.WithDescription("Queue job wait time (queue contention only). Subtracts the job's delay so intentional scheduling doesn't inflate percentiles."),
		metric.WithUnit("s"))
	if err != nil {
		return nil, err
	}
	failures, err := meter.Int64Counter("infisical.queue.job.failure.count",
		metric.WithDescription("Queue job failures classified by error type. attempts.exhausted=true means all retries are spent (real failure)."),
		metric.WithUnit("{failure}"))
	if err != nil {
		return nil, err
	}
	return &jobMetrics{jobs: jobs, duration: duration, wait: wait, failures: failures}, nil
}

// EnableMetrics records the job and queue-depth instruments from now on. Call
// it once, before workers start, when telemetry collection is on.
func (s *Service) EnableMetrics() error {
	metrics, err := newJobMetrics()
	if err != nil {
		return err
	}
	depth, err := otel.Meter(meterName).Int64ObservableGauge("infisical.queue.depth",
		metric.WithDescription("Number of jobs in each queue state (waiting, active, delayed, failed)"), metric.WithUnit("{job}"))
	if err != nil {
		return err
	}
	registration, err := otel.Meter(meterName).RegisterCallback(func(_ context.Context, observer metric.Observer) error {
		s.observeDepth(observer, depth)
		return nil
	}, depth)
	if err != nil {
		return err
	}
	s.named.mu.Lock()
	defer s.named.mu.Unlock()
	s.named.metrics = metrics
	s.named.depthGauge = registration
	return nil
}

// observeDepth reports each started queue. A queue nothing was enqueued on yet
// does not exist in Redis and is skipped; any other failure is logged, since a
// metric must never fail the process.
func (s *Service) observeDepth(observer metric.Observer, depth metric.Int64ObservableGauge) {
	s.named.mu.Lock()
	queues := make([]Name, 0, len(s.named.workers))
	for name := range s.named.workers {
		queues = append(queues, name)
	}
	s.named.mu.Unlock()

	for _, name := range queues {
		info, err := s.inspector.GetQueueInfo(string(name))
		if errors.Is(err, asynq.ErrQueueNotFound) {
			continue
		}
		if err != nil {
			s.logger.Warn("queue.depth gauge: reading queue failed", slog.String("queue", string(name)), slog.Any("error", err))
			continue
		}
		states := map[string]int{
			"waiting": info.Pending,
			"active":  info.Active,
			"delayed": info.Scheduled + info.Retry,
			"failed":  info.Archived,
		}
		for state, count := range states {
			observer.ObserveInt64(depth, int64(count),
				metric.WithAttributes(attribute.String("queue.name", string(name)), attribute.String("queue.state", state)))
		}
	}
}

// jobRun is what one attempt of a job looked like, for the instruments.
type jobRun struct {
	queue      Name
	job        string
	startedAt  time.Time
	enqueuedAt time.Time // zero when the producer did not stamp it
	delay      time.Duration
	err        error
	exhausted  bool
}

func (m *jobMetrics) record(ctx context.Context, run *jobRun) {
	outcome := "completed"
	if run.err != nil {
		outcome = "failed"
	}
	base := []attribute.KeyValue{attribute.String("queue.name", string(run.queue)), attribute.String("job.name", run.job)}
	withOutcome := metric.WithAttributes(append(base[:2:2], attribute.String("outcome", outcome))...)

	m.jobs.Add(ctx, 1, withOutcome)
	m.duration.Record(ctx, time.Since(run.startedAt).Seconds(), withOutcome)
	if run.err == nil {
		if !run.enqueuedAt.IsZero() {
			wait := max(run.startedAt.Sub(run.enqueuedAt)-run.delay, 0)
			m.wait.Record(ctx, wait.Seconds(), metric.WithAttributes(base...))
		}
		return
	}
	exhausted := "false"
	if run.exhausted {
		exhausted = "true"
	}
	m.failures.Add(ctx, 1, metric.WithAttributes(append(base[:2:2],
		attribute.String("error.type", errorType(run.err)), attribute.String("attempts.exhausted", exhausted))...))
}

// errorType is the closed set of error categories used as a metric label.
func errorType(err error) string {
	var netErr net.Error
	switch {
	case errors.Is(err, context.DeadlineExceeded):
		return "timeout"
	case errors.Is(err, context.Canceled):
		return "client_closed"
	case errors.As(err, &netErr):
		return "network"
	}
	var apiErr *errutil.Error
	if !errors.As(err, &apiErr) {
		return "unknown"
	}
	switch {
	case apiErr.Name == "DatabaseError":
		return "db"
	case apiErr.Status == 400 || apiErr.Status == 422:
		return "validation"
	case apiErr.Status == 401:
		return "auth"
	case apiErr.Status == 403:
		return "permission"
	case apiErr.Status == 404:
		return "not_found"
	case apiErr.Status == 429:
		return "rate_limit"
	case apiErr.Status == 408 || apiErr.Status == 504:
		return "timeout"
	default:
		return "internal"
	}
}
