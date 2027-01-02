package cron_test

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"strconv"
	"sync/atomic"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/redis/go-redis/v9"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/platform/cron"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/redlock"
)

const prefix = "{cron-test}"

type harness struct {
	server *miniredis.Miniredis
	client *redis.Client
	locker *redlock.Redlock
	// The clock starts 5ms after a minute boundary, so the "* * * * *" fire just became due.
	fire  time.Time
	start time.Time
}

func newHarness(t *testing.T) *harness {
	t.Helper()
	server := miniredis.RunT(t)
	client := redis.NewClient(&redis.Options{Addr: server.Addr()})
	t.Cleanup(func() { _ = client.Close() })
	settings := redlock.DefaultSettings()
	settings.RetryCount = 0
	return &harness{
		server: server, client: client, locker: redlock.New(client, settings),
		fire: time.Date(2026, 3, 15, 12, 0, 0, 0, time.UTC), start: time.Now(),
	}
}

func (h *harness) now() time.Time {
	return h.fire.Add(5*time.Millisecond + time.Since(h.start))
}

func (h *harness) options() cron.Options {
	noJitter := time.Duration(0)
	return cron.Options{
		SlotTTL: 2 * time.Second, SlotRefresh: 50 * time.Millisecond,
		EnqueueInterval: 20 * time.Millisecond, ProcessInterval: 20 * time.Millisecond,
		MinProcessAge: time.Millisecond, LeaseDuration: time.Second, HandlerTimeout: 500 * time.Millisecond,
		RetryBackoffBase: 30 * time.Millisecond, RetryBackoffMax: time.Second, DrainTimeout: 2 * time.Second,
		MaxJitter: &noJitter, KeyPrefix: prefix, Now: h.now,
	}
}

func (h *harness) manager(t *testing.T, opts cron.Options) *cron.Manager {
	t.Helper()
	m, err := cron.New(slog.New(slog.NewTextHandler(io.Discard, nil)), h.client, h.locker, opts)
	require.NoError(t, err)
	return m
}

func (h *harness) started(t *testing.T, opts cron.Options, jobs ...cron.Job) *cron.Manager {
	t.Helper()
	m := h.manager(t, opts)
	for _, job := range jobs {
		require.NoError(t, m.Register(job))
	}
	m.Start()
	t.Cleanup(func() { _ = m.Stop(context.Background()) })
	return m
}

func (h *harness) runKey(name string) string {
	return prefix + ":run:" + name + ":" + itoa(h.fire.UnixMilli())
}

func itoa(n int64) string { return strconv.FormatInt(n, 10) }

func everyMinute(name string, handler cron.Handler) cron.Job {
	return cron.Job{Name: name, Pattern: "* * * * *", Handler: handler, RunHashTTL: time.Hour}
}

func noop(context.Context) error { return nil }

func TestNew_RejectsBadOptions(t *testing.T) {
	h := newHarness(t)
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))

	opts := h.options()
	opts.KeyPrefix = "cron"
	_, err := cron.New(logger, h.client, h.locker, opts)
	require.ErrorContains(t, err, "must contain a non-empty Redis Cluster hash tag")

	opts = h.options()
	negative := -time.Second
	opts.MaxJitter = &negative
	_, err = cron.New(logger, h.client, h.locker, opts)
	require.ErrorContains(t, err, "must be a non-negative number")
}

func TestRegister_Validation(t *testing.T) {
	h := newHarness(t)
	m := h.manager(t, h.options())

	require.Error(t, m.Register(cron.Job{Name: "bad", Pattern: "not a cron", Handler: noop, RunHashTTL: time.Hour}))
	require.ErrorContains(t,
		m.Register(cron.Job{Name: "sub-minute", Pattern: "*/10 * * * * *", Handler: noop, RunHashTTL: time.Hour}),
		"must have 5 fields")

	require.NoError(t, m.Register(everyMinute("job", noop)))
	require.EqualError(t, m.Register(everyMinute("job", noop)), "cron[job] already registered")

	for _, pattern := range []string{"0 0 * * *", "*/5 * * * *", "0 */6 * * *", "30 2 * * 0", "0 0 1 * *"} {
		require.NoError(t, m.Register(cron.Job{Name: "p " + pattern, Pattern: pattern, Handler: noop, RunHashTTL: time.Hour}))
	}

	tooLong := everyMinute("too-long", noop)
	tooLong.HandlerTimeout = 2 * time.Second
	require.ErrorContains(t, m.Register(tooLong), "handlerTimeoutMs (2000) must be <= leaseDurationMs (1000)")

	matched := everyMinute("matched", noop)
	matched.HandlerTimeout = 2 * time.Second
	matched.LeaseDuration = 3 * time.Second
	require.NoError(t, m.Register(matched))
}

func TestRegister_RunHashTTLMustOutliveTheJitterCap(t *testing.T) {
	h := newHarness(t)
	opts := h.options()
	opts.MaxJitter = nil
	m := h.manager(t, opts)

	short := everyMinute("short", noop)
	short.RunHashTTL = 5 * time.Minute
	require.ErrorContains(t, m.Register(short), "runHashTtlS (300s) must exceed the maximum jitter window (300s)")

	short.RunHashTTL = 5*time.Minute + time.Second
	require.NoError(t, m.Register(short))
}

func TestRegister_DisabledJobAndDisabledSchedulingAreSkipped(t *testing.T) {
	h := newHarness(t)
	m := h.manager(t, h.options())
	disabled := everyMinute("off", noop)
	disabled.Disabled = true
	require.NoError(t, m.Register(disabled))
	require.Error(t, m.RunNow(context.Background(), "off"))

	opts := h.options()
	opts.SchedulingDisabled = true
	apiOnly := h.manager(t, opts)
	require.NoError(t, apiOnly.Register(everyMinute("job", noop)))
	require.Error(t, apiOnly.RunNow(context.Background(), "job"))
}

func TestSlots_ClaimFallThroughIdleAndRelease(t *testing.T) {
	h := newHarness(t)
	first := h.started(t, h.options())
	require.Eventually(t, func() bool { return h.server.Exists(prefix + ":slot:0") }, 2*time.Second, 5*time.Millisecond)
	firstWorker, _ := h.server.Get(prefix + ":slot:0")

	second := h.started(t, h.options())
	require.Eventually(t, func() bool { return h.server.Exists(prefix + ":slot:1") }, 2*time.Second, 5*time.Millisecond)
	secondWorker, _ := h.server.Get(prefix + ":slot:1")
	require.NotEqual(t, firstWorker, secondWorker)

	for _, slot := range []string{"2", "3", "4"} {
		require.NoError(t, h.server.Set(prefix+":slot:"+slot, "someone-else"))
	}
	var runs atomic.Int32
	idle := h.started(t, h.options(), everyMinute("idle-job", func(context.Context) error { runs.Add(1); return nil }))
	time.Sleep(200 * time.Millisecond)
	require.Zero(t, runs.Load(), "an instance without a slot neither enqueues nor runs")
	require.False(t, h.server.Exists(prefix+":last:idle-job"))

	// Stopped first so it cannot take over the slot released below.
	require.NoError(t, idle.Stop(context.Background()))
	require.NoError(t, first.Stop(context.Background()))
	require.False(t, h.server.Exists(prefix+":slot:0"))
	require.True(t, h.server.Exists(prefix+":slot:1"), "stop releases only its own slot")
	_ = second
}

func TestRun_FiresOnceAcrossInstancesAndRecordsCompletion(t *testing.T) {
	h := newHarness(t)
	var runs atomic.Int32
	job := func() cron.Job {
		return everyMinute("shared", func(context.Context) error { runs.Add(1); return nil })
	}
	h.started(t, h.options(), job())
	h.started(t, h.options(), job())

	require.Eventually(t, func() bool { return h.server.HGet(h.runKey("shared"), "status") == "completed" },
		5*time.Second, 10*time.Millisecond)
	time.Sleep(200 * time.Millisecond)
	require.Equal(t, int32(1), runs.Load())
	require.Equal(t, "1", h.server.HGet(h.runKey("shared"), "attempts"))
	require.Equal(t, itoa(h.fire.UnixMilli()), h.server.HGet(h.runKey("shared"), "scheduled_at"))
	pending, _ := h.client.ZCard(context.Background(), prefix+":pending").Result()
	require.Zero(t, pending)
	last, _ := h.server.Get(prefix + ":last:shared")
	require.Equal(t, itoa(h.fire.UnixMilli()), last)
}

func TestRun_FirstRegistrationSkipsAFireThatWasDueLongBefore(t *testing.T) {
	h := newHarness(t)
	h.fire = h.fire.Add(-30 * time.Second) // now is 30s past the fire, far beyond two enqueue ticks
	var runs atomic.Int32
	h.started(t, h.options(), everyMinute("late", func(context.Context) error { runs.Add(1); return nil }))

	require.Eventually(t, func() bool { return h.server.Exists(prefix + ":last:late") }, 2*time.Second, 5*time.Millisecond)
	time.Sleep(150 * time.Millisecond)
	require.Zero(t, runs.Load())
	require.False(t, h.server.Exists(h.runKey("late")))
}

func TestRun_FailedAttemptIsRetriedAfterBackoff(t *testing.T) {
	h := newHarness(t)
	var runs atomic.Int32
	h.started(t, h.options(), everyMinute("flaky", func(context.Context) error {
		if runs.Add(1) == 1 {
			return errors.New("first attempt fails")
		}
		return nil
	}))

	require.Eventually(t, func() bool { return h.server.HGet(h.runKey("flaky"), "status") == "completed" },
		5*time.Second, 10*time.Millisecond)
	require.Equal(t, int32(2), runs.Load())
	require.Equal(t, "2", h.server.HGet(h.runKey("flaky"), "attempts"))
	require.Equal(t, "first attempt fails", h.server.HGet(h.runKey("flaky"), "last_error"))
	require.NotEmpty(t, h.server.HGet(h.runKey("flaky"), "next_attempt_at"))
}

func TestRun_GivesUpAfterMaxAttempts(t *testing.T) {
	h := newHarness(t)
	var runs atomic.Int32
	job := everyMinute("broken", func(context.Context) error { runs.Add(1); return errors.New("always") })
	job.MaxAttempts = 2
	h.started(t, h.options(), job)

	require.Eventually(t, func() bool { return h.server.HGet(h.runKey("broken"), "status") == "failed" },
		5*time.Second, 10*time.Millisecond)
	time.Sleep(150 * time.Millisecond)
	require.Equal(t, int32(2), runs.Load())
	pending, _ := h.client.ZCard(context.Background(), prefix+":pending").Result()
	require.Zero(t, pending)
}

func TestRun_RetryThatWouldOverflowTheNextFireIsFinal(t *testing.T) {
	h := newHarness(t)
	opts := h.options()
	opts.RetryBackoffBase = 2 * time.Minute
	opts.RetryBackoffMax = 5 * time.Minute
	var runs atomic.Int32
	h.started(t, opts, everyMinute("overflow", func(context.Context) error { runs.Add(1); return errors.New("nope") }))

	require.Eventually(t, func() bool { return h.server.HGet(h.runKey("overflow"), "status") == "failed" },
		5*time.Second, 10*time.Millisecond)
	time.Sleep(100 * time.Millisecond)
	require.Equal(t, int32(1), runs.Load())
	require.Empty(t, h.server.HGet(h.runKey("overflow"), "next_attempt_at"))
}

func TestRun_HungHandlerIsFailedWithoutRetry(t *testing.T) {
	h := newHarness(t)
	opts := h.options()
	opts.HandlerTimeout = 50 * time.Millisecond
	release := make(chan struct{})
	t.Cleanup(func() { close(release) })
	var runs atomic.Int32
	h.started(t, opts, everyMinute("hung", func(context.Context) error {
		runs.Add(1)
		<-release
		return nil
	}))

	require.Eventually(t, func() bool { return h.server.HGet(h.runKey("hung"), "status") == "failed" },
		5*time.Second, 10*time.Millisecond)
	require.Contains(t, h.server.HGet(h.runKey("hung"), "last_error"), "handler exceeded 50ms")
	time.Sleep(150 * time.Millisecond)
	require.Equal(t, int32(1), runs.Load(), "a timed-out run waits for the next fire")
}

func TestRun_StalledRunIsReclaimedAndExpiredRunIsReaped(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()
	fire := itoa(h.fire.UnixMilli())
	stalledID := "stalled:" + fire
	require.NoError(t, h.client.HSet(ctx, prefix+":run:"+stalledID,
		"name", "stalled", "status", "running", "attempts", 1, "worker_id", "dead", "scheduled_at", fire).Err())
	require.NoError(t, h.client.ZAdd(ctx, prefix+":pending", redis.Z{Score: 1, Member: stalledID}).Err())
	require.NoError(t, h.client.Set(ctx, prefix+":last:stalled", fire, 0).Err())
	require.NoError(t, h.client.ZAdd(ctx, prefix+":pending", redis.Z{Score: 1, Member: "gone:1"}).Err())

	var runs atomic.Int32
	h.started(t, h.options(), everyMinute("stalled", func(context.Context) error { runs.Add(1); return nil }))

	require.Eventually(t, func() bool { return h.server.HGet(prefix+":run:"+stalledID, "status") == "completed" },
		5*time.Second, 10*time.Millisecond)
	require.Equal(t, int32(1), runs.Load())
	require.Equal(t, "2", h.server.HGet(prefix+":run:"+stalledID, "attempts"))
	require.Eventually(t, func() bool {
		pending, _ := h.client.ZCard(ctx, prefix+":pending").Result()
		return pending == 0
	}, 2*time.Second, 10*time.Millisecond)
}

func TestRun_JobUnknownToThisInstanceIsLeftForAnother(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()
	require.NoError(t, h.client.HSet(ctx, prefix+":run:other:1", "name", "other", "status", "pending", "attempts", 0).Err())
	require.NoError(t, h.client.ZAdd(ctx, prefix+":pending", redis.Z{Score: 1, Member: "other:1"}).Err())
	h.started(t, h.options())

	time.Sleep(200 * time.Millisecond)
	require.Equal(t, "pending", h.server.HGet(prefix+":run:other:1", "status"))
	pending, _ := h.client.ZCard(ctx, prefix+":pending").Result()
	require.Equal(t, int64(1), pending)
}

func TestStop_DrainsAnInFlightRunBeforeReleasingTheSlot(t *testing.T) {
	h := newHarness(t)
	entered := make(chan struct{})
	var finished atomic.Bool
	m := h.manager(t, h.options())
	require.NoError(t, m.Register(everyMinute("slow", func(context.Context) error {
		close(entered)
		time.Sleep(200 * time.Millisecond)
		finished.Store(true)
		return nil
	})))
	m.Start()
	<-entered

	require.NoError(t, m.Stop(context.Background()))
	require.True(t, finished.Load())
	require.Equal(t, "completed", h.server.HGet(h.runKey("slow"), "status"))
	require.False(t, h.server.Exists(prefix+":slot:0"))
}

func TestStop_GivesUpDrainingAfterTheDrainTimeout(t *testing.T) {
	h := newHarness(t)
	opts := h.options()
	opts.DrainTimeout = 50 * time.Millisecond
	entered := make(chan struct{})
	release := make(chan struct{})
	t.Cleanup(func() { close(release) })
	m := h.manager(t, opts)
	require.NoError(t, m.Register(everyMinute("stuck", func(context.Context) error {
		close(entered)
		<-release
		return nil
	})))
	m.Start()
	<-entered

	began := time.Now()
	require.NoError(t, m.Stop(context.Background()))
	require.Less(t, time.Since(began), 400*time.Millisecond)
	require.False(t, h.server.Exists(prefix+":slot:0"))
}

func TestRunNow_RunsEveryTimeWithoutTouchingTheSchedule(t *testing.T) {
	h := newHarness(t)
	m := h.manager(t, h.options())
	var runs atomic.Int32
	require.NoError(t, m.Register(everyMinute("manual", func(context.Context) error { runs.Add(1); return nil })))

	require.NoError(t, m.RunNow(context.Background(), "manual"))
	require.NoError(t, m.RunNow(context.Background(), "manual"))
	require.Equal(t, int32(2), runs.Load())
	require.Empty(t, h.server.Keys())
}

func TestRunNow_PropagatesErrorsAndNamesTimeoutsAndUnknownJobs(t *testing.T) {
	h := newHarness(t)
	opts := h.options()
	opts.HandlerTimeout = 30 * time.Millisecond
	m := h.manager(t, opts)
	boom := errors.New("boom")
	require.NoError(t, m.Register(everyMinute("failing", func(context.Context) error { return boom })))
	require.NoError(t, m.Register(everyMinute("slow", func(ctx context.Context) error {
		time.Sleep(200 * time.Millisecond)
		return nil
	})))

	require.ErrorIs(t, m.RunNow(context.Background(), "failing"), boom)

	var apiErr *errutil.Error
	require.ErrorAs(t, m.RunNow(context.Background(), "slow"), &apiErr)
	require.Equal(t, http.StatusGatewayTimeout, apiErr.Status)
	require.Equal(t, "Cron job 'slow' did not finish within 30ms. Its handler may still be running.", apiErr.Message)

	require.ErrorAs(t, m.RunNow(context.Background(), "missing"), &apiErr)
	require.Equal(t, http.StatusNotFound, apiErr.Status)
	require.Contains(t, apiErr.Message, "Cron job 'missing' is not registered on this instance.")
}
