package cron_test

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/platform/cron"
)

type lockedBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *lockedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *lockedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

func TestStartLocalRefresh_RejectsNonPositiveInterval(t *testing.T) {
	_, err := cron.StartLocalRefresh(slog.New(slog.DiscardHandler), cron.LocalRefresh{Name: "x", Task: func(context.Context) error { return nil }})
	require.ErrorContains(t, err, "[name=x]")
}

func TestStartLocalRefresh_RunsEveryIntervalAndStops(t *testing.T) {
	var runs atomic.Int32
	stop, err := cron.StartLocalRefresh(slog.New(slog.DiscardHandler), cron.LocalRefresh{
		Name: "cache", Interval: 20 * time.Millisecond,
		Task: func(context.Context) error { runs.Add(1); return nil },
	})
	require.NoError(t, err)
	require.Eventually(t, func() bool { return runs.Load() >= 3 }, 2*time.Second, 5*time.Millisecond)

	stop()
	stop()
	settled := runs.Load()
	time.Sleep(80 * time.Millisecond)
	require.Equal(t, settled, runs.Load())
}

func TestStartLocalRefresh_StopBeforeTheFirstRunCancelsIt(t *testing.T) {
	var runs atomic.Int32
	stop, err := cron.StartLocalRefresh(slog.New(slog.DiscardHandler), cron.LocalRefresh{
		Name: "cache", Interval: time.Hour,
		Task: func(context.Context) error { runs.Add(1); return nil },
	})
	require.NoError(t, err)
	stop()
	require.Zero(t, runs.Load())
}

func TestStartLocalRefresh_NeverOverlapsRuns(t *testing.T) {
	var active, overlaps, runs atomic.Int32
	stop, err := cron.StartLocalRefresh(slog.New(slog.DiscardHandler), cron.LocalRefresh{
		Name: "slow", Interval: 10 * time.Millisecond,
		Task: func(context.Context) error {
			if active.Add(1) > 1 {
				overlaps.Add(1)
			}
			time.Sleep(35 * time.Millisecond)
			active.Add(-1)
			runs.Add(1)
			return nil
		},
	})
	require.NoError(t, err)
	require.Eventually(t, func() bool { return runs.Load() >= 3 }, 2*time.Second, 5*time.Millisecond)
	stop()
	require.Zero(t, overlaps.Load())
}

func TestStartLocalRefresh_AFailureDoesNotStopLaterRunsAndTheCountResets(t *testing.T) {
	logs := &lockedBuffer{}
	var runs atomic.Int32
	stop, err := cron.StartLocalRefresh(slog.New(slog.NewTextHandler(logs, nil)), cron.LocalRefresh{
		Name: "flaky", Interval: 10 * time.Millisecond,
		Task: func(context.Context) error {
			switch runs.Add(1) {
			case 1, 2, 4:
				return errors.New("boom")
			}
			return nil
		},
	})
	require.NoError(t, err)
	require.Eventually(t, func() bool { return runs.Load() >= 5 }, 2*time.Second, 5*time.Millisecond)
	stop()

	require.Contains(t, logs.String(), "Local refresh failed [name=flaky] [consecutiveFailures=1]")
	require.Contains(t, logs.String(), "Local refresh failed [name=flaky] [consecutiveFailures=2]")
	require.NotContains(t, logs.String(), "[consecutiveFailures=3]")
}

func TestStartLocalRefresh_WarnsOnlyAboveTheSlowThreshold(t *testing.T) {
	logs := &lockedBuffer{}
	var runs atomic.Int32
	stop, err := cron.StartLocalRefresh(slog.New(slog.NewTextHandler(logs, nil)), cron.LocalRefresh{
		Name: "slowish", Interval: 10 * time.Millisecond, SlowRunThreshold: 20 * time.Millisecond,
		Task: func(context.Context) error {
			if runs.Add(1) == 2 {
				time.Sleep(40 * time.Millisecond)
			}
			return nil
		},
	})
	require.NoError(t, err)
	require.Eventually(t, func() bool { return runs.Load() >= 3 }, 2*time.Second, 5*time.Millisecond)
	stop()
	require.Equal(t, 1, bytes.Count([]byte(logs.String()), []byte("Local refresh exceeded 20ms [name=slowish]")))
}
