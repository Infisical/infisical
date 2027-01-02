package service

import (
	"context"
	"sync"
	"time"
)

// limiter admits limit holders at once and queues at most maxQueue more, each waiting until a deadline.
type limiter struct {
	slots    chan struct{}
	mu       sync.Mutex
	waiting  int
	maxQueue int
}

func newLimiter(limit, maxQueue int) *limiter {
	return &limiter{slots: make(chan struct{}, limit), maxQueue: maxQueue}
}

// acquire returns false when the queue is full or the deadline passes first.
func (l *limiter) acquire(ctx context.Context, deadline time.Time) bool {
	select {
	case l.slots <- struct{}{}:
		return true
	default:
	}
	l.mu.Lock()
	if l.waiting >= l.maxQueue {
		l.mu.Unlock()
		return false
	}
	l.waiting++
	l.mu.Unlock()
	defer func() {
		l.mu.Lock()
		l.waiting--
		l.mu.Unlock()
	}()
	timer := time.NewTimer(time.Until(deadline))
	defer timer.Stop()
	select {
	case l.slots <- struct{}{}:
		return true
	case <-timer.C:
		return false
	case <-ctx.Done():
		return false
	}
}

func (l *limiter) release() { <-l.slots }

func (l *limiter) idle() bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	return len(l.slots) == 0 && l.waiting == 0
}

// keyedLimiter bounds OCSP signing per CA and per process, and refuses outright past maxTotal in flight,
// so an anonymous caller cannot queue unbounded work.
type keyedLimiter struct {
	global      *limiter
	perKey      int
	maxWait     time.Duration
	maxQueue    int
	maxKeys     int
	maxTotal    int
	mu          sync.Mutex
	keys        map[string]*limiter
	totalActive int
}

func newKeyedLimiter(globalLimit, perKey int, maxWait time.Duration, maxQueue, maxKeys, maxTotal int) *keyedLimiter {
	return &keyedLimiter{
		global: newLimiter(globalLimit, maxQueue), perKey: perKey, maxWait: maxWait, maxQueue: maxQueue,
		maxKeys: maxKeys, maxTotal: maxTotal, keys: map[string]*limiter{},
	}
}

// run returns admitted=false when a cap refused the work; err is the work's own error.
func (k *keyedLimiter) run(ctx context.Context, key string, work func() error) (admitted bool, err error) {
	k.mu.Lock()
	if k.totalActive >= k.maxTotal {
		k.mu.Unlock()
		return false, nil
	}
	k.totalActive++
	l, ok := k.keys[key]
	if !ok {
		if len(k.keys) >= k.maxKeys {
			for existing, candidate := range k.keys {
				if candidate.idle() {
					delete(k.keys, existing)
				}
				if len(k.keys) < k.maxKeys {
					break
				}
			}
		}
		l = newLimiter(k.perKey, k.maxQueue)
		k.keys[key] = l
	}
	k.mu.Unlock()
	defer func() {
		k.mu.Lock()
		k.totalActive--
		k.mu.Unlock()
	}()

	deadline := time.Now().Add(k.maxWait)
	if !l.acquire(ctx, deadline) {
		return false, nil
	}
	defer l.release()
	if !k.global.acquire(ctx, deadline) {
		return false, nil
	}
	defer k.global.release()
	return true, work()
}
