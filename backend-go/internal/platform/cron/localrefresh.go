package cron

import (
	"context"
	"fmt"
	"log/slog"
	"math/rand/v2"
	"sync"
	"time"
)

const defaultSlowRunThreshold = time.Second

// LocalRefresh runs a task on every instance on a fixed interval, for
// process-local state (caches) that each instance must refresh itself. The
// first run lands at a random offset inside the interval so a fleet that
// booted together does not refresh in step.
type LocalRefresh struct {
	Name     string
	Interval time.Duration
	Task     func(ctx context.Context) error
	// SlowRunThreshold is the duration above which a run is logged as slow; one second when zero.
	SlowRunThreshold time.Duration
}

// StartLocalRefresh starts the refresh and returns its stop function, which
// is idempotent and waits for a run in progress.
func StartLocalRefresh(logger *slog.Logger, refresh LocalRefresh) (stop func(), err error) {
	if refresh.Interval <= 0 {
		return nil, fmt.Errorf("local refresh interval must be positive [name=%s]", refresh.Name)
	}
	if refresh.SlowRunThreshold == 0 {
		refresh.SlowRunThreshold = defaultSlowRunThreshold
	}
	ctx, cancel := context.WithCancel(context.Background())
	var loop sync.WaitGroup
	loop.Go(func() {
		select {
		case <-ctx.Done():
			return
		case <-time.After(rand.N(refresh.Interval)):
		}
		// The loop runs the task itself, so a run still in progress delays the next tick instead of overlapping it.
		ticker := time.NewTicker(refresh.Interval)
		defer ticker.Stop()
		failures := 0
		for {
			failures = runLocalRefresh(ctx, logger, refresh, failures)
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
			}
		}
	})
	return func() {
		cancel()
		loop.Wait()
	}, nil
}

func runLocalRefresh(ctx context.Context, logger *slog.Logger, refresh LocalRefresh, failures int) int {
	if ctx.Err() != nil {
		return failures
	}
	started := time.Now()
	if err := refresh.Task(ctx); err != nil {
		failures++
		logger.ErrorContext(ctx, fmt.Sprintf("Local refresh failed [name=%s] [consecutiveFailures=%d]", refresh.Name, failures), slog.Any("error", err))
	} else {
		failures = 0
	}
	duration := time.Since(started)
	logger.DebugContext(ctx, fmt.Sprintf("Local refresh finished [name=%s] [durationMs=%d]", refresh.Name, duration.Milliseconds()))
	if duration > refresh.SlowRunThreshold {
		logger.WarnContext(ctx, fmt.Sprintf("Local refresh exceeded %dms [name=%s] [durationMs=%d]",
			refresh.SlowRunThreshold.Milliseconds(), refresh.Name, duration.Milliseconds()))
	}
	return failures
}
