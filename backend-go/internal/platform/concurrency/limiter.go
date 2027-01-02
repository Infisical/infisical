// Package concurrency bounds how much work runs at once in this process. A Limiter admits up to a
// fixed number of callers and makes the rest wait in a bounded FIFO queue for a bounded time; a
// KeyedLimiter adds a per-key share so one key (an organization, a project) cannot use the whole
// budget. A caller that is not admitted gets a *Refusal saying why, and its work never runs.
package concurrency

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"time"
)

// Reason is why a caller was refused.
type Reason string

const (
	// ReasonQueueFull: every slot is busy and the wait queue is at its depth limit.
	ReasonQueueFull Reason = "queue-full"
	// ReasonWaitTimeout: the caller queued but no slot freed within the wait.
	ReasonWaitTimeout Reason = "wait-timeout"
	// ReasonTotalInFlight: running plus waiting callers across all keys reached the cap.
	ReasonTotalInFlight Reason = "total-in-flight"
)

// Scope is which budget refused the caller.
type Scope string

const (
	ScopeKey      Scope = "key"
	ScopeInstance Scope = "instance"
)

// Refusal is the error a limiter returns instead of running the work. A plain Limiter leaves Scope
// empty.
type Refusal struct {
	Scope  Scope
	Reason Reason
}

func (r *Refusal) Error() string {
	if r.Scope == "" {
		return fmt.Sprintf("concurrency: refused: %s", r.Reason)
	}
	return fmt.Sprintf("concurrency: refused by %s: %s", r.Scope, r.Reason)
}

// AsRefusal reports whether err is a limiter refusal, as opposed to an error from the work.
func AsRefusal(err error) (*Refusal, bool) {
	var refusal *Refusal
	ok := errors.As(err, &refusal)
	return refusal, ok
}

// Limiter admits at most Limit callers at once.
type Limiter struct {
	limit         int
	maxWait       time.Duration
	maxQueueDepth int

	mu     sync.Mutex
	active int
	queue  []chan struct{}
}

// NewLimiter returns a Limiter running limit callers at once, with up to maxQueueDepth more
// waiting at most maxWait each.
func NewLimiter(limit int, maxWait time.Duration, maxQueueDepth int) *Limiter {
	return &Limiter{limit: limit, maxWait: maxWait, maxQueueDepth: maxQueueDepth}
}

// Do runs work once a slot is free and returns its error. It returns a *Refusal without running
// work when the queue is full or the wait runs out, and ctx.Err() when ctx ends while waiting.
func (l *Limiter) Do(ctx context.Context, work func(ctx context.Context) error) error {
	return l.doWithin(ctx, l.maxWait, work)
}

func (l *Limiter) doWithin(ctx context.Context, wait time.Duration, work func(ctx context.Context) error) error {
	if err := l.acquire(ctx, wait); err != nil {
		return err
	}
	defer l.release()
	return work(ctx)
}

func (l *Limiter) acquire(ctx context.Context, wait time.Duration) error {
	l.mu.Lock()
	if l.active < l.limit {
		l.active++
		l.mu.Unlock()
		return nil
	}
	if len(l.queue) >= l.maxQueueDepth {
		l.mu.Unlock()
		return &Refusal{Reason: ReasonQueueFull}
	}
	admitted := make(chan struct{})
	l.queue = append(l.queue, admitted)
	l.mu.Unlock()

	timer := time.NewTimer(wait)
	defer timer.Stop()
	select {
	case <-admitted:
		return nil
	case <-timer.C:
		if l.abandon(admitted) {
			return &Refusal{Reason: ReasonWaitTimeout}
		}
		return nil
	case <-ctx.Done():
		if l.abandon(admitted) {
			return ctx.Err()
		}
		// A slot was handed over at the same moment; give it back rather than run cancelled work.
		l.release()
		return ctx.Err()
	}
}

// abandon removes a waiter from the queue. It returns false when the waiter was already handed a
// slot, which the caller then owns.
func (l *Limiter) abandon(admitted chan struct{}) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	for i, waiter := range l.queue {
		if waiter == admitted {
			l.queue = append(l.queue[:i], l.queue[i+1:]...)
			return true
		}
	}
	return false
}

// release hands the slot to the longest-waiting caller, or frees it when nobody waits.
func (l *Limiter) release() {
	l.mu.Lock()
	defer l.mu.Unlock()
	if len(l.queue) == 0 {
		l.active--
		return
	}
	next := l.queue[0]
	l.queue = l.queue[1:]
	close(next)
}

// Active is the number of callers holding a slot.
func (l *Limiter) Active() int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.active
}

// QueueDepth is the number of callers waiting for a slot.
func (l *Limiter) QueueDepth() int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return len(l.queue)
}

func (l *Limiter) idle() bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.active == 0 && len(l.queue) == 0
}
