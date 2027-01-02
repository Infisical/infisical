package concurrency_test

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/platform/concurrency"
)

var ctx = context.Background()

func noop(context.Context) error { return nil }

// hold returns work that blocks until gate is closed.
func hold(gate <-chan struct{}) func(context.Context) error {
	return func(context.Context) error {
		<-gate
		return nil
	}
}

// start runs do in a goroutine and returns a channel with its result.
func start(do func() error) <-chan error {
	done := make(chan error, 1)
	go func() { done <- do() }()
	return done
}

func requireRefusal(t *testing.T, err error, scope concurrency.Scope, reason concurrency.Reason) {
	t.Helper()
	refusal, ok := concurrency.AsRefusal(err)
	require.True(t, ok, "expected a refusal, got %v", err)
	assert.Equal(t, scope, refusal.Scope)
	assert.Equal(t, reason, refusal.Reason)
}

func TestLimiterDo_RunsImmediatelyUnderLimit(t *testing.T) {
	limiter := concurrency.NewLimiter(2, time.Second, 64)
	ran := false
	require.NoError(t, limiter.Do(ctx, func(context.Context) error { ran = true; return nil }))
	assert.True(t, ran)
	assert.Equal(t, 0, limiter.Active())
}

func TestLimiterDo_NeverExceedsLimit(t *testing.T) {
	limiter := concurrency.NewLimiter(2, 5*time.Second, 64)
	gate := make(chan struct{})
	var running, peak atomic.Int32
	var wg sync.WaitGroup
	for range 6 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_ = limiter.Do(ctx, func(context.Context) error {
				now := running.Add(1)
				for {
					seen := peak.Load()
					if now <= seen || peak.CompareAndSwap(seen, now) {
						break
					}
				}
				<-gate
				running.Add(-1)
				return nil
			})
		}()
	}
	require.Eventually(t, func() bool { return limiter.Active() == 2 && limiter.QueueDepth() == 4 }, time.Second, time.Millisecond)
	close(gate)
	wg.Wait()
	assert.LessOrEqual(t, peak.Load(), int32(2))
	assert.Equal(t, 0, limiter.Active())
}

func TestLimiterDo_HandsFreedSlotToQueuedCallerInOrder(t *testing.T) {
	limiter := concurrency.NewLimiter(1, 5*time.Second, 64)
	gate := make(chan struct{})
	var mu sync.Mutex
	var order []string
	record := func(name string) { mu.Lock(); order = append(order, name); mu.Unlock() }

	a := start(func() error {
		return limiter.Do(ctx, func(context.Context) error { <-gate; record("a"); return nil })
	})
	require.Eventually(t, func() bool { return limiter.Active() == 1 }, time.Second, time.Millisecond)
	b := start(func() error { return limiter.Do(ctx, func(context.Context) error { record("b"); return nil }) })
	require.Eventually(t, func() bool { return limiter.QueueDepth() == 1 }, time.Second, time.Millisecond)
	c := start(func() error { return limiter.Do(ctx, func(context.Context) error { record("c"); return nil }) })
	require.Eventually(t, func() bool { return limiter.QueueDepth() == 2 }, time.Second, time.Millisecond)

	close(gate)
	require.NoError(t, <-a)
	require.NoError(t, <-b)
	require.NoError(t, <-c)
	assert.Equal(t, []string{"a", "b", "c"}, order)
	assert.Equal(t, 0, limiter.Active())
	assert.Equal(t, 0, limiter.QueueDepth())
}

func TestLimiterDo_RefusesAfterWaitWithoutRunningWork(t *testing.T) {
	limiter := concurrency.NewLimiter(1, 30*time.Millisecond, 64)
	gate := make(chan struct{})
	holder := start(func() error { return limiter.Do(ctx, hold(gate)) })
	require.Eventually(t, func() bool { return limiter.Active() == 1 }, time.Second, time.Millisecond)

	ran := false
	err := limiter.Do(ctx, func(context.Context) error { ran = true; return nil })
	requireRefusal(t, err, "", concurrency.ReasonWaitTimeout)
	assert.False(t, ran)
	assert.Equal(t, 0, limiter.QueueDepth())

	close(gate)
	require.NoError(t, <-holder)
}

func TestLimiterDo_ReleasesSlotWhenWorkFails(t *testing.T) {
	limiter := concurrency.NewLimiter(1, time.Second, 64)
	boom := errors.New("boom")
	err := limiter.Do(ctx, func(context.Context) error { return boom })
	require.ErrorIs(t, err, boom)
	_, refused := concurrency.AsRefusal(err)
	assert.False(t, refused)
	assert.Equal(t, 0, limiter.Active())
	require.NoError(t, limiter.Do(ctx, noop))
}

func TestLimiterDo_RefusesAtOnceWhenQueueIsFull(t *testing.T) {
	limiter := concurrency.NewLimiter(1, 5*time.Second, 1)
	gate := make(chan struct{})
	holder := start(func() error { return limiter.Do(ctx, hold(gate)) })
	require.Eventually(t, func() bool { return limiter.Active() == 1 }, time.Second, time.Millisecond)
	queued := start(func() error { return limiter.Do(ctx, noop) })
	require.Eventually(t, func() bool { return limiter.QueueDepth() == 1 }, time.Second, time.Millisecond)

	began := time.Now()
	requireRefusal(t, limiter.Do(ctx, noop), "", concurrency.ReasonQueueFull)
	assert.Less(t, time.Since(began), time.Second)

	close(gate)
	require.NoError(t, <-holder)
	require.NoError(t, <-queued)
}

func TestLimiterDo_LeavesQueueWhenContextEnds(t *testing.T) {
	limiter := concurrency.NewLimiter(1, 5*time.Second, 64)
	gate := make(chan struct{})
	holder := start(func() error { return limiter.Do(ctx, hold(gate)) })
	require.Eventually(t, func() bool { return limiter.Active() == 1 }, time.Second, time.Millisecond)

	cancelled, cancel := context.WithCancel(ctx)
	waiter := start(func() error { return limiter.Do(cancelled, noop) })
	require.Eventually(t, func() bool { return limiter.QueueDepth() == 1 }, time.Second, time.Millisecond)
	cancel()
	require.ErrorIs(t, <-waiter, context.Canceled)
	assert.Equal(t, 0, limiter.QueueDepth())

	close(gate)
	require.NoError(t, <-holder)
	assert.Equal(t, 0, limiter.Active())
}

func keyed(change func(*concurrency.KeyedConfig)) *concurrency.KeyedLimiter {
	cfg := concurrency.KeyedConfig{
		GlobalLimit: 8, PerKeyLimit: 1, MaxWait: 20 * time.Millisecond,
		MaxQueueDepth: 64, MaxTrackedKeys: 8, MaxTotalInFlight: 512,
	}
	if change != nil {
		change(&cfg)
	}
	return concurrency.NewKeyedLimiter(cfg)
}

func TestKeyedLimiterDo_OneKeyCannotUseWholeGlobalBudget(t *testing.T) {
	limiter := keyed(func(c *concurrency.KeyedConfig) { c.PerKeyLimit = 2; c.MaxWait = 5 * time.Second })
	gate := make(chan struct{})
	var wg sync.WaitGroup
	for range 6 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_ = limiter.Do(ctx, "noisy", hold(gate))
		}()
	}
	require.Eventually(t, func() bool { return limiter.KeyQueueDepth("noisy") == 4 }, time.Second, time.Millisecond)
	assert.Equal(t, 2, limiter.GlobalActive())

	served := false
	require.NoError(t, limiter.Do(ctx, "quiet", func(context.Context) error { served = true; return nil }))
	assert.True(t, served)

	close(gate)
	wg.Wait()
}

func TestKeyedLimiterDo_TotalWaitIsBoundedAcrossBothQueues(t *testing.T) {
	limiter := keyed(func(c *concurrency.KeyedConfig) { c.GlobalLimit = 1; c.MaxWait = 200 * time.Millisecond })
	gate := make(chan struct{})
	holder := start(func() error { return limiter.Do(ctx, "other", hold(gate)) })
	require.Eventually(t, func() bool { return limiter.GlobalActive() == 1 }, time.Second, time.Millisecond)

	began := time.Now()
	first := start(func() error { return limiter.Do(ctx, "key", noop) })
	require.Eventually(t, func() bool { return limiter.GlobalQueueDepth() == 1 }, time.Second, time.Millisecond)
	second := start(func() error { return limiter.Do(ctx, "key", noop) })

	requireRefusal(t, <-first, concurrency.ScopeInstance, concurrency.ReasonWaitTimeout)
	// The second caller is refused by whichever queue it is in when the shared deadline passes.
	refusal, ok := concurrency.AsRefusal(<-second)
	require.True(t, ok)
	assert.Equal(t, concurrency.ReasonWaitTimeout, refusal.Reason)
	assert.Less(t, time.Since(began), 350*time.Millisecond, "the second caller must not wait once per queue")

	close(gate)
	require.NoError(t, <-holder)
}

func TestKeyedLimiterDo_PrunesIdleKeys(t *testing.T) {
	limiter := keyed(func(c *concurrency.KeyedConfig) { c.MaxTrackedKeys = 3; c.MaxWait = time.Second })
	for i := range 10 {
		require.NoError(t, limiter.Do(ctx, fmt.Sprintf("key-%d", i), noop))
	}
	assert.LessOrEqual(t, limiter.TrackedKeys(), 4)
}

func TestKeyedLimiterDo_ShedsAtTotalInFlightCapHoweverManyKeys(t *testing.T) {
	limiter := keyed(func(c *concurrency.KeyedConfig) {
		c.PerKeyLimit = 4
		c.MaxWait = time.Minute
		c.MaxTrackedKeys = 256
		c.MaxTotalInFlight = 32
	})
	gate := make(chan struct{})
	var wg sync.WaitGroup
	var refused atomic.Int32
	for key := range 64 {
		for range 10 {
			wg.Add(1)
			go func() {
				defer wg.Done()
				if _, ok := concurrency.AsRefusal(limiter.Do(ctx, fmt.Sprintf("key-%d", key), hold(gate))); ok {
					refused.Add(1)
				}
			}()
		}
	}
	require.Eventually(t, func() bool { return refused.Load() == 640-32 }, 5*time.Second, time.Millisecond)
	assert.Equal(t, 32, limiter.TotalInFlight())
	assert.LessOrEqual(t, limiter.TrackedKeys(), 32)

	close(gate)
	wg.Wait()
	assert.Equal(t, 0, limiter.TotalInFlight())
}

func TestKeyedLimiterDo_RefusalNamesTheBudgetThatWasFull(t *testing.T) {
	t.Run("own queue full blames the key", func(t *testing.T) {
		limiter := keyed(func(c *concurrency.KeyedConfig) { c.MaxQueueDepth = 0 })
		gate := make(chan struct{})
		holder := start(func() error { return limiter.Do(ctx, "key", hold(gate)) })
		require.Eventually(t, func() bool { return limiter.GlobalActive() == 1 }, time.Second, time.Millisecond)
		requireRefusal(t, limiter.Do(ctx, "key", noop), concurrency.ScopeKey, concurrency.ReasonQueueFull)
		close(gate)
		require.NoError(t, <-holder)
	})

	t.Run("waiting behind the same key blames the key", func(t *testing.T) {
		limiter := keyed(nil)
		gate := make(chan struct{})
		holder := start(func() error { return limiter.Do(ctx, "key", hold(gate)) })
		require.Eventually(t, func() bool { return limiter.GlobalActive() == 1 }, time.Second, time.Millisecond)
		requireRefusal(t, limiter.Do(ctx, "key", noop), concurrency.ScopeKey, concurrency.ReasonWaitTimeout)
		close(gate)
		require.NoError(t, <-holder)
	})

	t.Run("other keys holding every global slot blames the instance", func(t *testing.T) {
		limiter := keyed(func(c *concurrency.KeyedConfig) { c.GlobalLimit = 1 })
		gate := make(chan struct{})
		holder := start(func() error { return limiter.Do(ctx, "other", hold(gate)) })
		require.Eventually(t, func() bool { return limiter.GlobalActive() == 1 }, time.Second, time.Millisecond)
		requireRefusal(t, limiter.Do(ctx, "key", noop), concurrency.ScopeInstance, concurrency.ReasonWaitTimeout)
		assert.Equal(t, 0, limiter.KeyQueueDepth("key"))
		close(gate)
		require.NoError(t, <-holder)
	})

	t.Run("total in flight used up blames the instance", func(t *testing.T) {
		limiter := keyed(func(c *concurrency.KeyedConfig) { c.MaxTotalInFlight = 1 })
		gate := make(chan struct{})
		holder := start(func() error { return limiter.Do(ctx, "other", hold(gate)) })
		require.Eventually(t, func() bool { return limiter.TotalInFlight() == 1 }, time.Second, time.Millisecond)
		requireRefusal(t, limiter.Do(ctx, "key", noop), concurrency.ScopeInstance, concurrency.ReasonTotalInFlight)
		close(gate)
		require.NoError(t, <-holder)
	})
}
