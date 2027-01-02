// Package cron is the scheduled-job manager: every general-worker instance
// registers the same jobs, up to five of them hold a participant slot, and a
// fire runs once across the fleet under a Redis lease. It shares its Redis
// keys and scripts with the TS backend (src/lib/cron) so both can run side by
// side during a rolling deploy.
package cron

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"log/slog"
	"math/rand/v2"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/redis/go-redis/v9"
	robfig "github.com/robfig/cron/v3"

	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/redlock"
)

const (
	jitterIntervalFraction = 0.25 // keep below ~0.48 so a 30s retry fits before the next 1-min fire
	cronFieldCount         = 5
	participantSlots       = 5
	processBatchSize       = 50
	nextFireBuffer         = time.Second
	errorMessageMaxLen     = 4000
	justDueEnqueueTicks    = 2

	keyHashTag = "{cron}"

	statusPending   = "pending"
	statusRunning   = "running"
	statusCompleted = "completed"
	statusFailed    = "failed"

	enqueueAlreadyEnqueued  = 0
	enqueueEnqueued         = 1
	enqueueSkippedFirstFire = 2
)

// enqueueRunScript is the TS ENQUEUE_RUN_LUA, including its two migration
// branches, so a mixed fleet agrees on which fires were enqueued.
const enqueueRunScript = `
  local runKey, pendingZset, lastKey = KEYS[1], KEYS[2], KEYS[3]
  local name, scheduledAt, runHashTtlS, runId, enqueuedAtMs, eligibleAt, justBecameDue =
    ARGV[1], ARGV[2], ARGV[3], ARGV[4], ARGV[5], ARGV[6], ARGV[7] == '1'

  local last = tonumber(redis.call('get', lastKey))
  if last and last >= tonumber(scheduledAt) then
    return 0
  end

  if redis.call('exists', runKey) == 1 then
    redis.call('set', lastKey, scheduledAt)
    return 0
  end

  if not last and not justBecameDue then
    redis.call('set', lastKey, scheduledAt)
    return 2
  end

  redis.call('hset', runKey,
    'name', name,
    'scheduled_at', scheduledAt,
    'status', 'pending',
    'attempts', 0,
    'enqueued_at_ms', enqueuedAtMs)
  redis.call('expire', runKey, runHashTtlS)
  redis.call('zadd', pendingZset, eligibleAt, runId)
  redis.call('set', lastKey, scheduledAt)
  return 1
`

const releaseSlotIfMineScript = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end`

// Handler is one run of a job. ctx ends at the handler timeout; a handler
// that ignores it keeps running but its run is marked failed.
type Handler func(ctx context.Context) error

// Job is a registration. Pattern is five cron fields, evaluated in UTC.
type Job struct {
	Name    string
	Pattern string
	Handler Handler
	// RunHashTTL is how long a run's record lives in Redis; it must exceed the jitter cap.
	RunHashTTL time.Duration
	// MaxAttempts defaults to 3.
	MaxAttempts int
	// Disabled skips the registration (TS `enabled: false`).
	Disabled bool
	// HandlerTimeout and LeaseDuration override the manager's when non-zero.
	HandlerTimeout time.Duration
	LeaseDuration  time.Duration
}

// Registrar is what a domain depends on to schedule its jobs (TDomainCron).
type Registrar interface {
	Register(job Job) error
}

// Leaser runs fn while holding a lock on resources; *redlock.Redlock satisfies it.
type Leaser interface {
	Using(ctx context.Context, resources []string, duration time.Duration, routine func(ctx context.Context) error) error
}

// Options tune the manager; zero fields take the TS defaults.
type Options struct {
	SlotTTL          time.Duration
	SlotRefresh      time.Duration
	EnqueueInterval  time.Duration
	ProcessInterval  time.Duration
	MinProcessAge    time.Duration
	LeaseDuration    time.Duration
	HandlerTimeout   time.Duration
	RetryBackoffBase time.Duration
	RetryBackoffMax  time.Duration
	DrainTimeout     time.Duration
	// MaxJitter caps the per-job delay after a fire; nil is 5 minutes, zero disables jitter (dev).
	MaxJitter *time.Duration
	// KeyPrefix must contain a Redis Cluster hash tag. Tests override it.
	KeyPrefix string
	// SchedulingDisabled makes Register a no-op (api-only instances).
	SchedulingDisabled bool
	// Now is the clock, for tests.
	Now func() time.Time
}

func (o *Options) applyDefaults() {
	setDefault := func(field *time.Duration, value time.Duration) {
		if *field == 0 {
			*field = value
		}
	}
	setDefault(&o.SlotTTL, 60*time.Second)
	setDefault(&o.SlotRefresh, 30*time.Second)
	setDefault(&o.EnqueueInterval, 30*time.Second)
	setDefault(&o.ProcessInterval, 5*time.Second)
	setDefault(&o.MinProcessAge, time.Second)
	setDefault(&o.LeaseDuration, 5*time.Minute)
	setDefault(&o.HandlerTimeout, 5*time.Minute)
	setDefault(&o.RetryBackoffBase, 30*time.Second)
	setDefault(&o.RetryBackoffMax, 5*time.Minute)
	setDefault(&o.DrainTimeout, 25*time.Second)
	if o.MaxJitter == nil {
		jitter := 5 * time.Minute
		o.MaxJitter = &jitter
	}
	if o.KeyPrefix == "" {
		o.KeyPrefix = keyHashTag
	}
	if o.Now == nil {
		o.Now = time.Now
	}
}

type entry struct {
	Job
	schedule robfig.Schedule
}

type Manager struct {
	logger   *slog.Logger
	redis    redis.UniversalClient
	leaser   Leaser
	opts     Options
	workerID string

	mu             sync.Mutex
	entries        map[string]*entry
	order          []string
	lastEnqueuedAt map[string]int64
	currentSlot    int // -1 when none

	slotMu    sync.Mutex // serializes slot claim/refresh
	stopped   bool       // guarded by slotMu; a late refresh must not re-claim a released slot
	cancel    context.CancelFunc
	timers    sync.WaitGroup
	inFlightN int
}

var _ Registrar = (*Manager)(nil)

var errHandlerTimeout = errors.New("handler timeout")

func New(logger *slog.Logger, redisClient redis.UniversalClient, leaser Leaser, opts Options) (*Manager, error) {
	opts.applyDefaults()
	start := strings.Index(opts.KeyPrefix, "{")
	end := -1
	if start >= 0 {
		end = strings.Index(opts.KeyPrefix[start+1:], "}")
	}
	if start < 0 || end < 1 {
		return nil, fmt.Errorf(`cron: keyPrefix %q must contain a non-empty Redis Cluster hash tag, e.g. "{cron}"`, opts.KeyPrefix)
	}
	if *opts.MaxJitter < 0 {
		return nil, fmt.Errorf("cron: maxJitterMs (%d) must be a non-negative number", opts.MaxJitter.Milliseconds())
	}
	if opts.SchedulingDisabled {
		logger.InfoContext(context.Background(), "cron: scheduling disabled for this run mode, skipping every registration")
	}
	return &Manager{
		logger: logger, redis: redisClient, leaser: leaser, opts: opts, workerID: uuid.NewString(),
		entries: map[string]*entry{}, lastEnqueuedAt: map[string]int64{}, currentSlot: -1,
	}, nil
}

func (m *Manager) slotKey(i int) string       { return fmt.Sprintf("%s:slot:%d", m.opts.KeyPrefix, i) }
func (m *Manager) runKey(id string) string    { return m.opts.KeyPrefix + ":run:" + id }
func (m *Manager) leaseKey(id string) string  { return m.opts.KeyPrefix + ":lease:" + id }
func (m *Manager) lastKey(name string) string { return m.opts.KeyPrefix + ":last:" + name }
func (m *Manager) pendingKey() string         { return m.opts.KeyPrefix + ":pending" }

func (m *Manager) nowMs() int64 { return m.opts.Now().UnixMilli() }

func (m *Manager) Register(job Job) error {
	if m.opts.SchedulingDisabled {
		return nil
	}
	if job.Disabled {
		m.logger.InfoContext(context.Background(), fmt.Sprintf("cron[%s]: disabled", job.Name))
		return nil
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, exists := m.entries[job.Name]; exists {
		return fmt.Errorf("cron[%s] already registered", job.Name)
	}
	if len(strings.Fields(job.Pattern)) != cronFieldCount {
		return fmt.Errorf("cron[%s] pattern %q must have %d fields. The cron manager schedules at minute granularity; sub-minute work belongs on a timer or a queue", job.Name, job.Pattern, cronFieldCount)
	}
	schedule, err := robfig.ParseStandard(job.Pattern)
	if err != nil {
		return fmt.Errorf("cron[%s] invalid pattern %q: %w", job.Name, job.Pattern, err)
	}
	if job.RunHashTTL <= *m.opts.MaxJitter {
		return fmt.Errorf("cron[%s] runHashTtlS (%ds) must exceed the maximum jitter window (%ds), otherwise the run hash can expire before the run is picked up",
			job.Name, int(job.RunHashTTL.Seconds()), int(m.opts.MaxJitter.Seconds()))
	}
	if job.MaxAttempts == 0 {
		job.MaxAttempts = 3
	}
	e := &entry{Job: job, schedule: schedule}
	if m.handlerTimeout(e) > m.leaseDuration(e) {
		return fmt.Errorf("cron[%s] handlerTimeoutMs (%d) must be <= leaseDurationMs (%d)",
			job.Name, m.handlerTimeout(e).Milliseconds(), m.leaseDuration(e).Milliseconds())
	}
	m.entries[job.Name] = e
	m.order = append(m.order, job.Name)
	m.logger.InfoContext(context.Background(), fmt.Sprintf("cron[%s]: registered (pattern=%q)", job.Name, job.Pattern))
	return nil
}

func (m *Manager) handlerTimeout(e *entry) time.Duration {
	if e.HandlerTimeout != 0 {
		return e.HandlerTimeout
	}
	return m.opts.HandlerTimeout
}

func (m *Manager) leaseDuration(e *entry) time.Duration {
	if e.LeaseDuration != 0 {
		return e.LeaseDuration
	}
	return m.opts.LeaseDuration
}

// prevFire is the latest fire strictly before now. The schedule only steps
// forward, so it walks from increasingly distant starting points.
func prevFire(schedule robfig.Schedule, now time.Time) time.Time {
	now = now.UTC()
	for _, lookback := range []time.Duration{2 * time.Minute, time.Hour, 25 * time.Hour, 32 * 24 * time.Hour, 367 * 24 * time.Hour, 9 * 366 * 24 * time.Hour} {
		var prev time.Time
		for fire := schedule.Next(now.Add(-lookback)); !fire.IsZero() && fire.Before(now); fire = schedule.Next(fire) {
			prev = fire
		}
		if !prev.IsZero() {
			return prev
		}
	}
	return time.Time{}
}

func nextFire(schedule robfig.Schedule, now time.Time) time.Time {
	return schedule.Next(now.UTC())
}

func (m *Manager) jitterWindowMs(intervalMs int64) int64 {
	window := min(int64(float64(intervalMs)*jitterIntervalFraction), m.opts.MaxJitter.Milliseconds(), max(0, intervalMs-nextFireBuffer.Milliseconds()))
	return window
}

// jitterOffsetMs is deterministic per job name, so every instance computes the same delay.
func jitterOffsetMs(name string, windowMs int64) int64 {
	if windowMs <= 0 {
		return 0
	}
	sum := sha256.Sum256([]byte(name))
	var first48 int64
	for _, b := range sum[:6] {
		first48 = first48<<8 | int64(b)
	}
	return first48 % windowMs
}

func (m *Manager) eligibleAtMs(name string, scheduledAt, nextFireAt int64) int64 {
	return scheduledAt + jitterOffsetMs(name, m.jitterWindowMs(nextFireAt-scheduledAt))
}

func (m *Manager) claimOrRefreshSlot(ctx context.Context) error {
	m.slotMu.Lock()
	defer m.slotMu.Unlock()
	if m.stopped {
		return nil
	}

	if slot := m.slot(); slot >= 0 {
		refreshed, err := m.redis.SetXX(ctx, m.slotKey(slot), m.workerID, m.opts.SlotTTL).Result()
		if err != nil {
			return err
		}
		if refreshed {
			return nil
		}
		m.logger.InfoContext(ctx, fmt.Sprintf("cron: lost slot %d [worker=%s]", slot, m.workerID))
		m.setSlot(-1)
	}
	for i := range participantSlots {
		claimed, err := m.redis.SetNX(ctx, m.slotKey(i), m.workerID, m.opts.SlotTTL).Result()
		if err != nil {
			return err
		}
		if claimed {
			m.setSlot(i)
			m.logger.InfoContext(ctx, fmt.Sprintf("cron: claimed slot %d [worker=%s]", i, m.workerID))
			return nil
		}
	}
	return nil
}

func (m *Manager) slot() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.currentSlot
}

func (m *Manager) setSlot(slot int) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.currentSlot = slot
}

func (m *Manager) registered() []*entry {
	m.mu.Lock()
	defer m.mu.Unlock()
	entries := make([]*entry, 0, len(m.order))
	for _, name := range m.order {
		entries = append(entries, m.entries[name])
	}
	return entries
}

func (m *Manager) enqueueTick(ctx context.Context) error {
	if m.slot() < 0 {
		return nil
	}
	for _, e := range m.registered() {
		now := m.opts.Now()
		prev := prevFire(e.schedule, now)
		if prev.IsZero() {
			continue
		}
		scheduledAt := prev.UnixMilli()
		m.mu.Lock()
		cached, seen := m.lastEnqueuedAt[e.Name]
		m.mu.Unlock()
		if seen && cached == scheduledAt {
			continue
		}

		id := fmt.Sprintf("%s:%d", e.Name, scheduledAt)
		next := nextFire(e.schedule, now)
		eligibleAt := m.eligibleAtMs(e.Name, scheduledAt, next.UnixMilli())
		justBecameDue := "0"
		if now.UnixMilli()-scheduledAt <= justDueEnqueueTicks*m.opts.EnqueueInterval.Milliseconds() {
			justBecameDue = "1"
		}
		result, err := m.redis.Eval(ctx, enqueueRunScript,
			[]string{m.runKey(id), m.pendingKey(), m.lastKey(e.Name)},
			e.Name, scheduledAt, int64(e.RunHashTTL.Seconds()), id, now.UnixMilli(), eligibleAt, justBecameDue).Int64()
		if err != nil {
			return err
		}
		switch result {
		case enqueueEnqueued:
			m.logger.InfoContext(ctx, fmt.Sprintf("cron[%s]: enqueued run [id=%s] [scheduled_at=%s] [eligible_at=%s]",
				e.Name, id, isoTime(scheduledAt), isoTime(eligibleAt)))
		case enqueueSkippedFirstFire:
			m.logger.InfoContext(ctx, fmt.Sprintf("cron[%s]: first registration, skipped the fire due before it, next fire is the first run [scheduled_at=%s] [next_fire=%s]",
				e.Name, isoTime(scheduledAt), isoTime(next.UnixMilli())))
		}
		m.mu.Lock()
		m.lastEnqueuedAt[e.Name] = scheduledAt
		m.mu.Unlock()
	}
	return nil
}

func isoTime(ms int64) string {
	return time.UnixMilli(ms).UTC().Format("2006-01-02T15:04:05.000Z")
}

func (m *Manager) processTick(ctx context.Context) error {
	if m.slot() < 0 {
		return nil
	}
	ids, err := m.redis.ZRangeByScore(ctx, m.pendingKey(), &redis.ZRangeBy{
		Min: "-inf", Max: strconv.FormatInt(m.nowMs(), 10), Offset: 0, Count: processBatchSize,
	}).Result()
	if err != nil {
		return err
	}
	rand.Shuffle(len(ids), func(i, j int) { ids[i], ids[j] = ids[j], ids[i] })
	for _, id := range ids {
		if err := m.processCandidate(ctx, id); err != nil {
			m.logger.ErrorContext(ctx, "cron: processCandidate failed", slog.Any("err", err), slog.String("id", id))
		}
	}
	return nil
}

func (m *Manager) processCandidate(ctx context.Context, id string) error {
	data, err := m.redis.HGetAll(ctx, m.runKey(id)).Result()
	if err != nil {
		return err
	}
	name := data["name"]
	if name == "" {
		m.logger.ErrorContext(ctx, fmt.Sprintf("cron: pending run expired before it was claimed and will not execute, raise its runHashTtlS [id=%s]", id))
		return m.redis.ZRem(ctx, m.pendingKey(), id).Err()
	}

	m.mu.Lock()
	e := m.entries[name]
	m.mu.Unlock()
	if e == nil {
		return nil
	}

	isPending := data["status"] == statusPending
	isStalled := false
	if data["status"] == statusRunning {
		leases, err := m.redis.Exists(ctx, m.leaseKey(id)).Result()
		if err != nil {
			return err
		}
		isStalled = leases == 0
	}
	if !isPending && !isStalled {
		return nil
	}
	if isPending {
		// A missing or malformed timestamp reads as 0: old enough to process.
		enqueuedAtMs, err := strconv.ParseInt(data["enqueued_at_ms"], 10, 64)
		if err != nil {
			enqueuedAtMs = 0
		}
		if m.nowMs()-enqueuedAtMs < m.opts.MinProcessAge.Milliseconds() {
			return nil
		}
	}

	attempts, err := strconv.Atoi(data["attempts"])
	if err != nil {
		attempts = 0
	}
	if attempts >= e.MaxAttempts {
		if err := m.markFailedFinal(ctx, id, nil); err != nil {
			return err
		}
		m.logger.ErrorContext(ctx, fmt.Sprintf("cron[%s]: max attempts reached [id=%s]", name, id))
		return nil
	}
	if isStalled {
		m.logger.InfoContext(ctx, fmt.Sprintf("cron[%s]: re-claiming stalled run [id=%s] [previous_worker=%s]", name, id, data["worker_id"]))
	}

	m.trackInFlight(1)
	defer m.trackInFlight(-1)
	// The run outlives the tick that claimed it, and Stop drains it rather than canceling it.
	runCtx := context.WithoutCancel(ctx)
	err = m.leaser.Using(runCtx, []string{m.leaseKey(id)}, m.leaseDuration(e), func(context.Context) error {
		m.executeUnderLease(runCtx, e, id, attempts+1)
		return nil
	})
	// A lease that could not be taken or released means another worker has the run.
	var lockErr *redlock.ExecutionError
	if err != nil && !errors.As(err, &lockErr) {
		m.logger.ErrorContext(ctx, fmt.Sprintf("cron[%s]: unexpected error acquiring lease [id=%s]", name, id), slog.Any("err", err))
	}
	return nil
}

func (m *Manager) trackInFlight(delta int) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.inFlightN += delta
}

func (m *Manager) inFlightRuns() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.inFlightN
}

func (m *Manager) executeUnderLease(ctx context.Context, e *entry, id string, attempt int) {
	err := m.redis.HSet(ctx, m.runKey(id),
		"status", statusRunning, "worker_id", m.workerID, "started_at", m.nowMs(), "attempts", attempt).Err()
	if err != nil {
		m.logger.ErrorContext(ctx, fmt.Sprintf("cron[%s]: failed to mark run as running [id=%s]", e.Name, id), slog.Any("err", err))
		return
	}

	started := time.Now()
	m.logger.InfoContext(ctx, fmt.Sprintf("cron[%s]: start (attempt %d/%d) [id=%s]", e.Name, attempt, e.MaxAttempts, id))

	runErr := runWithTimeout(ctx, e.Handler, m.handlerTimeout(e))
	if runErr == nil {
		runErr = m.markCompleted(ctx, id)
		if runErr == nil {
			m.logger.InfoContext(ctx, fmt.Sprintf("cron[%s]: complete [id=%s] [duration_ms=%d]", e.Name, id, time.Since(started).Milliseconds()))
			return
		}
	}

	timedOut := errors.Is(runErr, errHandlerTimeout)
	backoff := min(m.opts.RetryBackoffBase<<min(attempt-1, 30), m.opts.RetryBackoffMax)
	nextAttemptAt := m.nowMs() + backoff.Milliseconds()
	fitsBeforeNextFire := nextAttemptAt+nextFireBuffer.Milliseconds() < nextFire(e.schedule, m.opts.Now()).UnixMilli()
	final := timedOut || attempt >= e.MaxAttempts || !fitsBeforeNextFire

	var stateErr error
	if final {
		stateErr = m.markFailedFinal(ctx, id, runErr)
	} else {
		stateErr = m.markPendingRetry(ctx, id, runErr, nextAttemptAt)
	}
	if stateErr != nil {
		m.logger.ErrorContext(ctx, fmt.Sprintf("cron[%s]: failed to mark run state after attempt %d [id=%s]", e.Name, attempt, id),
			slog.Any("err", stateErr), slog.Any("originalErr", runErr))
	}

	outcome := "failed (will retry)"
	switch {
	case timedOut:
		outcome = "timed out (no retry, wait for next fire)"
	case final:
		outcome = "failed (giving up)"
	}
	m.logger.ErrorContext(ctx, fmt.Sprintf("cron[%s]: attempt %d %s [id=%s]", e.Name, attempt, outcome, id), slog.Any("err", runErr))
}

// runWithTimeout stops waiting at the timeout; it cannot stop a handler that ignores ctx.
func runWithTimeout(ctx context.Context, handler Handler, timeout time.Duration) error {
	handlerCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	done := make(chan error, 1)
	go func() {
		defer func() {
			if recovered := recover(); recovered != nil {
				done <- fmt.Errorf("handler panicked: %v", recovered)
			}
		}()
		done <- handler(handlerCtx)
	}()
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case err := <-done:
		return err
	case <-timer.C:
		return fmt.Errorf("handler exceeded %dms: %w", timeout.Milliseconds(), errHandlerTimeout)
	}
}

func truncateError(err error) string {
	message := err.Error()
	if len(message) > errorMessageMaxLen {
		return message[:errorMessageMaxLen]
	}
	return message
}

func (m *Manager) markCompleted(ctx context.Context, id string) error {
	if err := m.redis.HSet(ctx, m.runKey(id), "status", statusCompleted, "completed_at", m.nowMs()).Err(); err != nil {
		return err
	}
	return m.redis.ZRem(ctx, m.pendingKey(), id).Err()
}

func (m *Manager) markFailedFinal(ctx context.Context, id string, cause error) error {
	fields := []any{"status", statusFailed, "completed_at", m.nowMs()}
	if cause != nil {
		fields = append(fields, "last_error", truncateError(cause))
	}
	if err := m.redis.HSet(ctx, m.runKey(id), fields...).Err(); err != nil {
		return err
	}
	return m.redis.ZRem(ctx, m.pendingKey(), id).Err()
}

func (m *Manager) markPendingRetry(ctx context.Context, id string, cause error, nextAttemptAt int64) error {
	err := m.redis.HSet(ctx, m.runKey(id),
		"status", statusPending, "last_error", truncateError(cause), "next_attempt_at", nextAttemptAt).Err()
	if err != nil {
		return err
	}
	return m.redis.ZAdd(ctx, m.pendingKey(), redis.Z{Score: float64(nextAttemptAt), Member: id}).Err()
}

// Start claims a slot and begins the enqueue and process ticks. Call it only
// on instances that run general workers.
func (m *Manager) Start() {
	ctx, cancel := context.WithCancel(context.Background())
	m.cancel = cancel
	m.every(ctx, m.opts.SlotRefresh, "slot refresh", m.claimOrRefreshSlot)
	m.every(ctx, m.opts.EnqueueInterval, "enqueue tick", m.enqueueTick)
	m.every(ctx, m.opts.ProcessInterval, "process tick", m.processTick)
	m.timers.Go(func() {
		if err := m.claimOrRefreshSlot(ctx); err != nil {
			m.logger.ErrorContext(ctx, "cron: initial slot claim failed", slog.Any("err", err))
		}
	})
}

// every runs fn on an interval. A tick that is still running does not delay
// the next, as with setInterval: a long job must not stall the other jobs.
func (m *Manager) every(ctx context.Context, interval time.Duration, label string, fn func(context.Context) error) {
	m.timers.Go(func() {
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				go func() {
					if err := fn(ctx); err != nil && ctx.Err() == nil {
						m.logger.ErrorContext(ctx, "cron: "+label+" failed", slog.Any("err", err))
					}
				}()
			}
		}
	})
}

// Stop ends the ticks, waits up to the drain timeout for in-flight runs, and
// releases the slot. Runs still active after the timeout are recovered by
// another worker once their lease expires.
func (m *Manager) Stop(ctx context.Context) error {
	if m.cancel != nil {
		m.cancel()
	}
	m.timers.Wait()

	if active := m.inFlightRuns(); active > 0 {
		m.logger.InfoContext(ctx, fmt.Sprintf("cron: draining %d in-flight run(s) [worker=%s]", active, m.workerID))
		deadline := time.Now().Add(m.opts.DrainTimeout)
		for m.inFlightRuns() > 0 && time.Now().Before(deadline) {
			time.Sleep(10 * time.Millisecond)
		}
		if remaining := m.inFlightRuns(); remaining > 0 {
			m.logger.WarnContext(ctx, fmt.Sprintf("cron: drain timeout reached after %dms with %d run(s) still active — relying on lease TTL for recovery [worker=%s]",
				m.opts.DrainTimeout.Milliseconds(), remaining, m.workerID))
		}
	}

	m.slotMu.Lock()
	defer m.slotMu.Unlock()
	m.stopped = true
	slot := m.slot()
	if slot < 0 {
		return nil
	}
	if err := m.redis.Eval(ctx, releaseSlotIfMineScript, []string{m.slotKey(slot)}, m.workerID).Err(); err != nil {
		return fmt.Errorf("cron: releasing slot %d: %w", slot, err)
	}
	m.logger.InfoContext(ctx, fmt.Sprintf("cron: released slot %d [worker=%s]", slot, m.workerID))
	m.setSlot(-1)
	return nil
}

// RunNow runs a registered job's handler immediately, outside the schedule.
func (m *Manager) RunNow(ctx context.Context, name string) error {
	m.mu.Lock()
	e := m.entries[name]
	m.mu.Unlock()
	if e == nil {
		return errutil.NotFound("Cron job '%s' is not registered on this instance. Jobs are registered only on instances that run general workers, and only when the job is turned on there.", name)
	}
	m.logger.InfoContext(ctx, fmt.Sprintf("cron[%s]: triggered on demand", name))
	timeout := m.handlerTimeout(e)
	err := runWithTimeout(ctx, e.Handler, timeout)
	if errors.Is(err, errHandlerTimeout) {
		return errutil.GatewayTimeout("Cron job '%s' did not finish within %dms. Its handler may still be running.", name, timeout.Milliseconds()).WithErr(err)
	}
	return err
}
