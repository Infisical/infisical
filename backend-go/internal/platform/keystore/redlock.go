package keystore

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"math"
	mathrand "math/rand/v2"
	"time"

	"github.com/redis/go-redis/v9"
)

const (
	redlockAcquireScript = `
  -- Return 0 if an entry already exists.
  for i, key in ipairs(KEYS) do
    if redis.call("exists", key) == 1 then
      return 0
    end
  end

  -- Create an entry for each provided key.
  for i, key in ipairs(KEYS) do
    redis.call("set", key, ARGV[1], "PX", ARGV[2])
  end

  -- Return the number of entries added.
  return #KEYS
`

	redlockExtendScript = `
  -- Return 0 if an entry exists with a *different* lock value.
  for i, key in ipairs(KEYS) do
    if redis.call("get", key) ~= ARGV[1] then
      return 0
    end
  end

  -- Update the entry for each provided key.
  for i, key in ipairs(KEYS) do
    redis.call("set", key, ARGV[1], "PX", ARGV[2])
  end

  -- Return the number of entries updated.
  return #KEYS
`

	redlockReleaseScript = `
  local count = 0
  for i, key in ipairs(KEYS) do
    -- Only remove entries for *this* lock value.
    if redis.call("get", key) == ARGV[1] then
      redis.pcall("del", key)
      count = count + 1
    end
  end

  -- Return the number of entries removed.
  return count
`
)

// ErrResourceLocked is the cause of a LockExecutionError when another owner holds one of the resources.
var ErrResourceLocked = errors.New("keystore: resource is locked by another owner")

// LockExecutionError reports that a lock operation did not succeed within its retry window.
type LockExecutionError struct {
	Message string
	// Attempts holds the failure of each try, in order.
	Attempts []error
}

func (e *LockExecutionError) Error() string { return e.Message }

// IsLockHeldByAnotherOwner tells a contended lock apart from a Redis failure.
func IsLockHeldByAnotherOwner(err error) bool {
	var execErr *LockExecutionError
	if !errors.As(err, &execErr) {
		return false
	}
	for _, attempt := range execErr.Attempts {
		if errors.Is(attempt, ErrResourceLocked) {
			return true
		}
	}
	return false
}

// LockSettings tunes lock retries. A nil pointer or zero struct passed to Acquire keeps the Redlock's
// own settings; RetryCount -1 retries until the context ends.
type LockSettings struct {
	RetryCount int
	// NoRetry makes a single attempt; it exists because a zero RetryCount means "not set".
	NoRetry     bool
	RetryDelay  time.Duration
	RetryJitter time.Duration
	// DriftFactor is the share of the lock duration assumed lost to clock drift. Defaults to 0.01.
	DriftFactor float64
}

// Redlock is a lock on a single Redis primary, compatible with the locks TypeScript pods take:
// same key layout, same scripts, so both backends exclude each other.
type Redlock struct {
	client   redis.UniversalClient
	settings LockSettings
}

// NewRedlock applies the node-redlock defaults (200ms delay, 100ms jitter, 0.01 drift) to unset fields.
// RetryCount is used as given.
func NewRedlock(client redis.UniversalClient, settings LockSettings) *Redlock {
	if settings.RetryDelay == 0 {
		settings.RetryDelay = 200 * time.Millisecond
	}
	if settings.RetryJitter == 0 {
		settings.RetryJitter = 100 * time.Millisecond
	}
	if settings.DriftFactor == 0 {
		settings.DriftFactor = 0.01
	}
	return &Redlock{client: client, settings: settings}
}

// Lock is a held lock. It expires by itself at Expiration if never released.
type Lock struct {
	redlock    *Redlock
	memory     *MemoryKeyStore
	Resources  []string
	Value      string
	Expiration time.Time
}

func (r *Redlock) merged(override *LockSettings) LockSettings {
	if override == nil {
		return r.settings
	}
	s := r.settings
	if override.RetryCount != 0 {
		s.RetryCount = override.RetryCount
	}
	if override.NoRetry {
		s.RetryCount = 0
	}
	if override.RetryDelay != 0 {
		s.RetryDelay = override.RetryDelay
	}
	if override.RetryJitter != 0 {
		s.RetryJitter = override.RetryJitter
	}
	if override.DriftFactor != 0 {
		s.DriftFactor = override.DriftFactor
	}
	return s
}

func (r *Redlock) Acquire(ctx context.Context, resources []string, duration time.Duration, settings *LockSettings) (*Lock, error) {
	s := r.merged(settings)
	buf := make([]byte, 16)
	if _, err := rand.Read(buf); err != nil {
		return nil, err
	}
	value := hex.EncodeToString(buf)

	start, err := r.execute(ctx, redlockAcquireScript, resources, s, value, duration.Milliseconds())
	if err != nil {
		// A context that ended mid-call may have left the keys set; they must not outlive this attempt.
		_ = r.client.Eval(context.WithoutCancel(ctx), redlockReleaseScript, resources, value).Err()
		return nil, err
	}
	return &Lock{redlock: r, Resources: resources, Value: value, Expiration: start.Add(duration - drift(s, duration))}, nil
}

// drift allows for the configured clock drift plus 2ms of Redis expiry precision.
func drift(s LockSettings, duration time.Duration) time.Duration {
	ms := math.Round(s.DriftFactor*float64(duration.Milliseconds())) + 2
	return time.Duration(ms) * time.Millisecond
}

// Release gives the lock up. The error is informational: the lock expires by itself, and callers
// release after their protected work has already committed, so they should log it and carry on.
func (l *Lock) Release(ctx context.Context) error {
	l.Expiration = time.Time{}
	if l.memory != nil {
		l.memory.releaseLock(l)
		return nil
	}
	s := l.redlock.settings
	_, err := l.redlock.execute(context.WithoutCancel(ctx), redlockReleaseScript, l.Resources, s, l.Value)
	return err
}

// Extend keeps the lock for duration from now and returns the renewed lock; the receiver is spent.
func (l *Lock) Extend(ctx context.Context, duration time.Duration) (*Lock, error) {
	if l.Expiration.Before(time.Now()) {
		return nil, &LockExecutionError{Message: "Cannot extend an already-expired lock."}
	}
	if l.memory != nil {
		renewed := *l
		renewed.Expiration = time.Now().Add(duration)
		l.Expiration = time.Time{}
		return &renewed, nil
	}
	s := l.redlock.settings
	start, err := l.redlock.execute(ctx, redlockExtendScript, l.Resources, s, l.Value, duration.Milliseconds())
	if err != nil {
		return nil, err
	}
	l.Expiration = time.Time{}
	return &Lock{redlock: l.redlock, Resources: l.Resources, Value: l.Value, Expiration: start.Add(duration - drift(s, duration))}, nil
}

func (r *Redlock) execute(ctx context.Context, script string, keys []string, s LockSettings, args ...any) (time.Time, error) {
	var attempts []error
	for {
		start := time.Now()
		n, err := r.client.Eval(ctx, script, keys, args...).Int()
		if err == nil && n == len(keys) {
			return start, nil
		}
		if err == nil {
			err = ErrResourceLocked
		}
		attempts = append(attempts, err)

		if s.RetryCount != -1 && len(attempts) > s.RetryCount {
			break
		}
		jitter := time.Duration(math.Floor((mathrand.Float64()*2 - 1) * float64(s.RetryJitter)))
		if sleep(ctx, max(0, s.RetryDelay+jitter)) != nil {
			attempts = append(attempts, ctx.Err())
			break
		}
	}
	return time.Time{}, &LockExecutionError{
		Message:  "The operation was unable to achieve a quorum during its retry window.",
		Attempts: attempts,
	}
}
