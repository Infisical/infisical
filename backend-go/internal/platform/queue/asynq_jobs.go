package queue

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"sync"
	"time"

	"github.com/hibiken/asynq"
	"go.opentelemetry.io/otel/metric"

	"github.com/infisical/api/internal/platform/runmode"
)

const (
	// BullMQ jobs have no timeout; asynq would otherwise cancel a job after 30 minutes.
	jobTimeout = 24 * time.Hour
	// How long in-flight jobs get to finish on shutdown before asynq requeues them.
	workerShutdownTimeout = 25 * time.Second

	schedulersKey         = "infisical:queue:job-schedulers"
	schedulerTickInterval = time.Second
	// A fired job keeps its ID this long after completing, so an instance whose
	// clock runs behind does not fire the same tick again.
	schedulerFireRetention = 2 * time.Minute
)

// envelope is the stored task payload: the job data plus the per-job options
// asynq has no field for.
type envelope struct {
	Data       json.RawMessage  `json:"data,omitempty"`
	Backoff    *envelopeBackoff `json:"backoff,omitempty"`
	KeepFailed bool             `json:"keepFailed,omitempty"`
	// EnqueuedAtMs and DelayMs let the worker measure how long the job waited for a free worker.
	EnqueuedAtMs int64 `json:"enqueuedAtMs,omitempty"`
	DelayMs      int64 `json:"delayMs,omitempty"`
}

type envelopeBackoff struct {
	Type    BackoffType `json:"type"`
	DelayMs int64       `json:"delayMs"`
}

type worker struct {
	queue   Name
	handler JobHandler
	opts    WorkerOptions
	server  *asynq.Server
}

// namedQueues is the state behind the Queue interface on Service.
type namedQueues struct {
	mu      sync.Mutex
	modes   runmode.Modes
	workers map[Name]*worker
	running bool
	stop    chan struct{}
	done    sync.WaitGroup
	// metrics is nil until EnableMetrics.
	metrics    *jobMetrics
	depthGauge metric.Registration
}

func newNamedQueues() *namedQueues {
	return &namedQueues{modes: runmode.All(), workers: map[Name]*worker{}, stop: make(chan struct{})}
}

var _ Queue = (*Service)(nil)

// SetRunModes decides which queues this process consumes. Call it before Start; every mode is on by default.
func (s *Service) SetRunModes(modes runmode.Modes) {
	s.named.mu.Lock()
	defer s.named.mu.Unlock()
	s.named.modes = modes
}

func (s *Service) consumes(queue Name) bool {
	if slices.Contains(SecretScanningQueues, queue) {
		return s.named.modes.SecretScanning
	}
	return s.named.modes.GeneralWorkers
}

func (s *Service) Enqueue(ctx context.Context, queue Name, jobName string, payload any, opts JobOptions) error {
	if opts.Repeat != nil {
		schedulerID := opts.JobID
		if schedulerID == "" {
			schedulerID = jobName
		}
		template := JobTemplate{Name: jobName, Payload: payload, Options: opts}
		template.Options.Repeat = nil
		template.Options.JobID = ""
		return s.UpsertJobScheduler(ctx, queue, schedulerID, *opts.Repeat, template)
	}
	data, err := marshalPayload(payload)
	if err != nil {
		return fmt.Errorf("queue: encoding payload of job %s on %s: %w", jobName, queue, err)
	}
	return s.enqueueRaw(ctx, queue, jobName, data, opts)
}

func marshalPayload(payload any) (json.RawMessage, error) {
	if payload == nil {
		return nil, nil
	}
	if raw, ok := payload.(json.RawMessage); ok {
		return raw, nil
	}
	return json.Marshal(payload)
}

func (s *Service) enqueueRaw(ctx context.Context, queue Name, jobName string, data json.RawMessage, opts JobOptions) error {
	env := envelope{Data: data, KeepFailed: opts.KeepFailed, EnqueuedAtMs: time.Now().UnixMilli(), DelayMs: opts.Delay.Milliseconds()}
	if opts.Backoff != nil {
		env.Backoff = &envelopeBackoff{Type: opts.Backoff.Type, DelayMs: opts.Backoff.Delay.Milliseconds()}
	}
	body, err := json.Marshal(env)
	if err != nil {
		return fmt.Errorf("queue: encoding job %s on %s: %w", jobName, queue, err)
	}

	asynqOpts := []asynq.Option{
		asynq.Queue(string(queue)),
		asynq.MaxRetry(opts.maxAttempts() - 1),
		asynq.Timeout(jobTimeout),
	}
	switch {
	case opts.JobID != "":
		asynqOpts = append(asynqOpts, asynq.TaskID(opts.JobID))
	case opts.DeduplicationID != "":
		asynqOpts = append(asynqOpts, asynq.TaskID("de:"+opts.DeduplicationID))
	}
	if opts.Delay > 0 {
		asynqOpts = append(asynqOpts, asynq.ProcessIn(opts.Delay))
	}
	if opts.KeepCompleted > 0 {
		asynqOpts = append(asynqOpts, asynq.Retention(opts.KeepCompleted))
	}

	info, err := s.client.EnqueueContext(ctx, asynq.NewTask(jobName, body), asynqOpts...)
	if errors.Is(err, asynq.ErrTaskIDConflict) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("queue: enqueueing job %s on %s: %w", jobName, queue, err)
	}
	s.logger.DebugContext(ctx, "Queue job enqueued",
		slog.String("queue", string(queue)), slog.String("job", jobName), slog.String("jobId", info.ID))
	return nil
}

func (s *Service) StartWorker(queue Name, handler JobHandler, opts WorkerOptions) error {
	s.named.mu.Lock()
	defer s.named.mu.Unlock()
	if _, exists := s.named.workers[queue]; exists {
		return fmt.Errorf("%s queue is already initialized", queue)
	}
	w := &worker{queue: queue, handler: handler, opts: opts}
	s.named.workers[queue] = w
	if s.named.running {
		return s.launch(w)
	}
	return nil
}

// launch starts consuming a queue when this process's run mode owns it. Caller holds named.mu.
func (s *Service) launch(w *worker) error {
	if !s.consumes(w.queue) {
		return nil
	}
	limiter := newRateLimiter(w.opts.Limiter)
	metrics := s.named.metrics
	w.server = asynq.NewServerFromRedisClient(s.redisClient, asynq.Config{
		Concurrency:     max(w.opts.Concurrency, 1),
		Queues:          map[string]int{string(w.queue): 1},
		Logger:          newAsynqLogger(s.logger),
		ShutdownTimeout: workerShutdownTimeout,
		RetryDelayFunc:  retryDelay,
	})
	handler := asynq.HandlerFunc(func(ctx context.Context, task *asynq.Task) error {
		if err := limiter.wait(ctx); err != nil {
			return err
		}
		return s.runJob(ctx, w, task, metrics)
	})
	if err := w.server.Start(handler); err != nil {
		return fmt.Errorf("queue: starting worker for %s: %w", w.queue, err)
	}
	return nil
}

func (s *Service) runJob(ctx context.Context, w *worker, task *asynq.Task, metrics *jobMetrics) error {
	var env envelope
	if err := json.Unmarshal(task.Payload(), &env); err != nil {
		return fmt.Errorf("queue: decoding job %s on %s: %w: %w", task.Type(), w.queue, err, asynq.SkipRetry)
	}
	jobID, _ := asynq.GetTaskID(ctx)
	attemptsMade, _ := asynq.GetRetryCount(ctx)
	maxRetry, _ := asynq.GetMaxRetry(ctx)
	job := &Job{
		ID: jobID, Queue: w.queue, Name: task.Type(), Payload: env.Data,
		AttemptsMade: attemptsMade, MaxAttempts: maxRetry + 1,
	}

	startedAt := time.Now()
	err := w.handler(ctx, job)
	exhausted := err != nil && attemptsMade >= maxRetry
	if metrics != nil {
		run := &jobRun{queue: w.queue, job: job.Name, startedAt: startedAt, delay: time.Duration(env.DelayMs) * time.Millisecond, err: err, exhausted: exhausted}
		if env.EnqueuedAtMs > 0 {
			run.enqueuedAt = time.UnixMilli(env.EnqueuedAtMs)
		}
		metrics.record(ctx, run)
	}
	if err == nil {
		return nil
	}
	s.logger.ErrorContext(ctx, fmt.Sprintf("Queue job failed [queue=%s] [job=%s] [jobId=%s] [attempt=%d] [attemptsExhausted=%t]",
		w.queue, job.Name, job.ID, attemptsMade+1, exhausted), slog.Any("error", err))
	if exhausted && !env.KeepFailed {
		// removeOnFail: completing the task deletes it, where a returned error would archive it.
		return nil
	}
	return err
}

func retryDelay(retried int, _ error, task *asynq.Task) time.Duration {
	var env envelope
	if err := json.Unmarshal(task.Payload(), &env); err != nil || env.Backoff == nil {
		return 0
	}
	backoff := Backoff{Type: env.Backoff.Type, Delay: time.Duration(env.Backoff.DelayMs) * time.Millisecond}
	return backoff.delayAfter(retried + 1)
}

type storedScheduler struct {
	Queue      Name             `json:"queue"`
	ID         string           `json:"id"`
	Pattern    string           `json:"pattern,omitempty"`
	EveryMs    int64            `json:"everyMs,omitempty"`
	JobName    string           `json:"jobName"`
	Data       json.RawMessage  `json:"data,omitempty"`
	Attempts   int              `json:"attempts,omitempty"`
	Backoff    *envelopeBackoff `json:"backoff,omitempty"`
	KeepFailed bool             `json:"keepFailed,omitempty"`
	// EnqueuedAtMs and DelayMs let the worker measure how long the job waited for a free worker.
	EnqueuedAtMs int64 `json:"enqueuedAtMs,omitempty"`
	DelayMs      int64 `json:"delayMs,omitempty"`
}

func (st storedScheduler) repeat() Repeat {
	return Repeat{Pattern: st.Pattern, Every: time.Duration(st.EveryMs) * time.Millisecond}
}

func schedulerField(queue Name, schedulerID string) string {
	return string(queue) + ":" + schedulerID
}

func (s *Service) UpsertJobScheduler(ctx context.Context, queue Name, schedulerID string, repeat Repeat, template JobTemplate) error {
	if err := repeat.validate(); err != nil {
		return err
	}
	data, err := marshalPayload(template.Payload)
	if err != nil {
		return fmt.Errorf("queue: encoding payload of scheduler %s on %s: %w", schedulerID, queue, err)
	}
	stored := storedScheduler{
		Queue: queue, ID: schedulerID, Pattern: repeat.Pattern, EveryMs: repeat.Every.Milliseconds(),
		JobName: template.Name, Data: data, Attempts: template.Options.Attempts, KeepFailed: template.Options.KeepFailed,
	}
	if stored.JobName == "" {
		stored.JobName = schedulerID
	}
	if b := template.Options.Backoff; b != nil {
		stored.Backoff = &envelopeBackoff{Type: b.Type, DelayMs: b.Delay.Milliseconds()}
	}
	body, err := json.Marshal(stored)
	if err != nil {
		return fmt.Errorf("queue: encoding scheduler %s on %s: %w", schedulerID, queue, err)
	}
	if err := s.redisClient.HSet(ctx, schedulersKey, schedulerField(queue, schedulerID), body).Err(); err != nil {
		return fmt.Errorf("queue: saving scheduler %s on %s: %w", schedulerID, queue, err)
	}
	return nil
}

func (s *Service) RemoveJobScheduler(ctx context.Context, queue Name, schedulerID string) error {
	if err := s.redisClient.HDel(ctx, schedulersKey, schedulerField(queue, schedulerID)).Err(); err != nil {
		return fmt.Errorf("queue: removing scheduler %s on %s: %w", schedulerID, queue, err)
	}
	return nil
}

func (s *Service) StopJobByID(_ context.Context, queue Name, jobID string) error {
	err := s.inspector.DeleteTask(string(queue), jobID)
	if err == nil || errors.Is(err, asynq.ErrTaskNotFound) || errors.Is(err, asynq.ErrQueueNotFound) {
		return nil
	}
	return fmt.Errorf("queue: removing job %s from %s: %w", jobID, queue, err)
}

// runSchedulers fires due repeatable jobs until stop closes. Every worker
// process runs it; the fire's job ID makes the enqueue happen once.
func (s *Service) runSchedulers() {
	defer s.named.done.Done()
	ticker := time.NewTicker(schedulerTickInterval)
	defer ticker.Stop()
	last := time.Now()
	for {
		select {
		case <-s.named.stop:
			return
		case now := <-ticker.C:
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			if err := s.fireDueSchedulers(ctx, last, now); err != nil {
				s.logger.ErrorContext(ctx, "queue: firing job schedulers failed", slog.Any("error", err))
			}
			cancel()
			last = now
		}
	}
}

func (s *Service) fireDueSchedulers(ctx context.Context, after, now time.Time) error {
	entries, err := s.redisClient.HGetAll(ctx, schedulersKey).Result()
	if err != nil {
		return fmt.Errorf("loading schedulers: %w", err)
	}
	var errs []error
	for field, body := range entries {
		var stored storedScheduler
		if err := json.Unmarshal([]byte(body), &stored); err != nil {
			errs = append(errs, fmt.Errorf("decoding scheduler %s: %w", field, err))
			continue
		}
		fire, due := latestFire(stored.repeat(), after, now)
		if !due {
			continue
		}
		opts := JobOptions{
			JobID:         fmt.Sprintf("repeat:%s:%d", stored.ID, fire.UnixMilli()),
			Attempts:      stored.Attempts,
			KeepFailed:    stored.KeepFailed,
			KeepCompleted: schedulerFireRetention,
		}
		if stored.Backoff != nil {
			opts.Backoff = &Backoff{Type: stored.Backoff.Type, Delay: time.Duration(stored.Backoff.DelayMs) * time.Millisecond}
		}
		if err := s.enqueueRaw(ctx, stored.Queue, stored.JobName, stored.Data, opts); err != nil {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

// latestFire is the last fire time in (after, now]; missed fires are not replayed.
func latestFire(repeat Repeat, after, now time.Time) (time.Time, bool) {
	var fire time.Time
	for next := repeat.next(after); !next.IsZero() && !next.After(now); next = repeat.next(next) {
		fire = next
	}
	return fire, !fire.IsZero()
}

// rateLimiter spaces job starts so at most Max begin per Duration.
type rateLimiter struct {
	mu     sync.Mutex
	limit  *RateLimit
	starts []time.Time
}

func newRateLimiter(limit *RateLimit) *rateLimiter {
	if limit == nil || limit.Max <= 0 || limit.Duration <= 0 {
		return &rateLimiter{}
	}
	return &rateLimiter{limit: limit}
}

func (l *rateLimiter) wait(ctx context.Context) error {
	if l.limit == nil {
		return nil
	}
	for {
		wait := l.reserve(time.Now())
		if wait <= 0 {
			return nil
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(wait):
		}
	}
}

// reserve records a start and returns 0, or returns how long until a slot frees.
func (l *rateLimiter) reserve(now time.Time) time.Duration {
	l.mu.Lock()
	defer l.mu.Unlock()
	windowStart := now.Add(-l.limit.Duration)
	l.starts = slices.DeleteFunc(l.starts, func(start time.Time) bool { return !start.After(windowStart) })
	if len(l.starts) < l.limit.Max {
		l.starts = append(l.starts, now)
		return 0
	}
	return l.starts[0].Sub(windowStart)
}
