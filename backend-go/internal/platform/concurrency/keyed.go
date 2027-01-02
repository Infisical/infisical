package concurrency

import (
	"context"
	"sync"
	"time"
)

// KeyedConfig sizes a KeyedLimiter.
type KeyedConfig struct {
	// GlobalLimit is how many callers run at once across all keys.
	GlobalLimit int
	// PerKeyLimit is how many callers of one key run at once.
	PerKeyLimit int
	// MaxWait bounds a caller's total wait across its key's queue and the global queue.
	MaxWait time.Duration
	// MaxQueueDepth bounds each queue (one per key, one global).
	MaxQueueDepth int
	// MaxTrackedKeys is the number of per-key limiters kept before idle ones are dropped.
	MaxTrackedKeys int
	// MaxTotalInFlight caps running plus waiting callers over all keys, so traffic spread over many
	// keys cannot queue without bound.
	MaxTotalInFlight int
}

// KeyedLimiter gives each key a share of one global budget.
type KeyedLimiter struct {
	cfg    KeyedConfig
	global *Limiter

	mu            sync.Mutex
	perKey        map[string]*Limiter
	keyOrder      []string
	totalInFlight int
}

func NewKeyedLimiter(cfg KeyedConfig) *KeyedLimiter {
	return &KeyedLimiter{
		cfg:    cfg,
		global: NewLimiter(cfg.GlobalLimit, cfg.MaxWait, cfg.MaxQueueDepth),
		perKey: make(map[string]*Limiter),
	}
}

// Do runs work for key once both the key's share and the global budget have room. A *Refusal names
// the budget that had none: ScopeKey when the key's own callers were in the way, ScopeInstance when
// other keys were.
func (k *KeyedLimiter) Do(ctx context.Context, key string, work func(ctx context.Context) error) error {
	keyLimiter, refusal := k.enter(key)
	if refusal != nil {
		return refusal
	}
	defer k.leave()

	// One deadline for both queues: a caller waits MaxWait in total, not once per queue.
	deadline := time.Now().Add(k.cfg.MaxWait)
	if err := keyLimiter.acquire(ctx, k.cfg.MaxWait); err != nil {
		return scoped(err, ScopeKey)
	}
	defer keyLimiter.release()

	if err := k.global.acquire(ctx, max(0, time.Until(deadline))); err != nil {
		return scoped(err, ScopeInstance)
	}
	defer k.global.release()

	return work(ctx)
}

func scoped(err error, scope Scope) error {
	if refusal, ok := AsRefusal(err); ok {
		return &Refusal{Scope: scope, Reason: refusal.Reason}
	}
	return err
}

func (k *KeyedLimiter) enter(key string) (*Limiter, *Refusal) {
	k.mu.Lock()
	defer k.mu.Unlock()
	if k.totalInFlight >= k.cfg.MaxTotalInFlight {
		return nil, &Refusal{Scope: ScopeInstance, Reason: ReasonTotalInFlight}
	}
	k.totalInFlight++

	limiter, ok := k.perKey[key]
	if !ok {
		k.pruneIdleLocked()
		limiter = NewLimiter(k.cfg.PerKeyLimit, k.cfg.MaxWait, k.cfg.MaxQueueDepth)
		k.perKey[key] = limiter
		k.keyOrder = append(k.keyOrder, key)
	}
	return limiter, nil
}

func (k *KeyedLimiter) leave() {
	k.mu.Lock()
	k.totalInFlight--
	k.mu.Unlock()
}

// pruneIdleLocked drops idle per-key limiters, oldest first, while more than MaxTrackedKeys exist.
func (k *KeyedLimiter) pruneIdleLocked() {
	if len(k.perKey) <= k.cfg.MaxTrackedKeys {
		return
	}
	kept := k.keyOrder[:0]
	for i, key := range k.keyOrder {
		if len(k.perKey) <= k.cfg.MaxTrackedKeys {
			kept = append(kept, k.keyOrder[i:]...)
			break
		}
		if k.perKey[key].idle() {
			delete(k.perKey, key)
			continue
		}
		kept = append(kept, key)
	}
	k.keyOrder = kept
}

// GlobalActive is the number of callers running across all keys.
func (k *KeyedLimiter) GlobalActive() int { return k.global.Active() }

// GlobalQueueDepth is the number of callers holding their key's slot and waiting for a global one.
func (k *KeyedLimiter) GlobalQueueDepth() int { return k.global.QueueDepth() }

// KeyQueueDepth is the number of callers waiting behind others of the same key.
func (k *KeyedLimiter) KeyQueueDepth(key string) int {
	k.mu.Lock()
	limiter := k.perKey[key]
	k.mu.Unlock()
	if limiter == nil {
		return 0
	}
	return limiter.QueueDepth()
}

// TrackedKeys is the number of per-key limiters currently kept.
func (k *KeyedLimiter) TrackedKeys() int {
	k.mu.Lock()
	defer k.mu.Unlock()
	return len(k.perKey)
}

// TotalInFlight is running plus waiting callers across all keys.
func (k *KeyedLimiter) TotalInFlight() int {
	k.mu.Lock()
	defer k.mu.Unlock()
	return k.totalInFlight
}
