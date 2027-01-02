// Package redlock is the distributed lock the TS backend ships in
// src/lib/red-lock: the same Lua scripts and key layout, against the single
// Redis deployment the server is configured with.
package redlock

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"math/big"
	"sync"
	"time"

	"github.com/redis/go-redis/v9"
)

const acquireScript = `
  for i, key in ipairs(KEYS) do
    if redis.call("exists", key) == 1 then
      return 0
    end
  end
  for i, key in ipairs(KEYS) do
    redis.call("set", key, ARGV[1], "PX", ARGV[2])
  end
  return #KEYS
`

const extendScript = `
  for i, key in ipairs(KEYS) do
    if redis.call("get", key) ~= ARGV[1] then
      return 0
    end
  end
  for i, key in ipairs(KEYS) do
    redis.call("set", key, ARGV[1], "PX", ARGV[2])
  end
  return #KEYS
`

const releaseScript = `
  local count = 0
  for i, key in ipairs(KEYS) do
    if redis.call("get", key) == ARGV[1] then
      redis.pcall("del", key)
      count = count + 1
    end
  end
  return count
`

// ErrResourceLocked means another owner holds at least one of the requested resources.
var ErrResourceLocked = errors.New("redlock: the operation was applied to: 0 of the requested resources")

// ExecutionError is returned once every attempt to acquire, extend or release failed.
type ExecutionError struct {
	Attempts int
	Err      error
}

func (e *ExecutionError) Error() string {
	return fmt.Sprintf("redlock: the operation was unable to achieve a quorum during its retry window (attempts=%d): %v", e.Attempts, e.Err)
}

func (e *ExecutionError) Unwrap() error { return e.Err }

// IsLockHeldByAnotherOwner reports whether err is a failed acquisition caused by
// contention rather than by Redis being unreachable.
func IsLockHeldByAnotherOwner(err error) bool {
	return errors.Is(err, ErrResourceLocked)
}

// Settings mirror the TS defaults. RetryCount -1 retries until the context ends.
type Settings struct {
	DriftFactor                 float64
	RetryCount                  int
	RetryDelay                  time.Duration
	RetryJitter                 time.Duration
	AutomaticExtensionThreshold time.Duration
}

func DefaultSettings() Settings {
	return Settings{
		DriftFactor:                 0.01,
		RetryCount:                  10,
		RetryDelay:                  200 * time.Millisecond,
		RetryJitter:                 100 * time.Millisecond,
		AutomaticExtensionThreshold: 500 * time.Millisecond,
	}
}

type Redlock struct {
	client   redis.UniversalClient
	settings Settings
}

func New(client redis.UniversalClient, settings Settings) *Redlock {
	return &Redlock{client: client, settings: settings}
}

// Lock is a held lock. It is not safe to Extend and Release concurrently.
type Lock struct {
	redlock    *Redlock
	resources  []string
	value      string
	expiration time.Time
}

func (l *Lock) Resources() []string   { return l.resources }
func (l *Lock) Expiration() time.Time { return l.expiration }

func (l *Lock) Release(ctx context.Context) error {
	l.expiration = time.Time{}
	_, err := l.redlock.execute(ctx, releaseScript, l.resources, []any{l.value}, Settings{RetryCount: 0})
	return err
}

func (l *Lock) Extend(ctx context.Context, duration time.Duration) error {
	if !l.expiration.After(time.Now()) {
		return &ExecutionError{Err: errors.New("cannot extend an already-expired lock")}
	}
	start := time.Now()
	if _, err := l.redlock.execute(ctx, extendScript, l.resources, []any{l.value, duration.Milliseconds()}, l.redlock.settings); err != nil {
		return err
	}
	l.expiration = start.Add(duration - l.redlock.drift(duration))
	return nil
}

func (r *Redlock) drift(duration time.Duration) time.Duration {
	return time.Duration(r.settings.DriftFactor*float64(duration)) + 2*time.Millisecond
}

// Acquire locks every resource or none. All resources must hash to one Redis
// Cluster slot (use a hash tag).
func (r *Redlock) Acquire(ctx context.Context, resources []string, duration time.Duration) (*Lock, error) {
	return r.AcquireWith(ctx, resources, duration, r.settings)
}

func (r *Redlock) AcquireWith(ctx context.Context, resources []string, duration time.Duration, settings Settings) (*Lock, error) {
	if duration < time.Millisecond || duration%time.Millisecond != 0 {
		return nil, errors.New("redlock: duration must be an integer value in milliseconds")
	}
	value, err := randomValue()
	if err != nil {
		return nil, err
	}
	start := time.Now()
	if _, err := r.execute(ctx, acquireScript, resources, []any{value, duration.Milliseconds()}, settings); err != nil {
		return nil, err
	}
	return &Lock{redlock: r, resources: resources, value: value, expiration: start.Add(duration - r.drift(duration))}, nil
}

// Using runs routine while holding the lock, extending it until routine
// returns. The context passed to routine is cancelled when the lock could not
// be extended and has expired.
func (r *Redlock) Using(ctx context.Context, resources []string, duration time.Duration, routine func(ctx context.Context) error) error {
	return r.UsingWith(ctx, resources, duration, r.settings, routine)
}

func (r *Redlock) UsingWith(ctx context.Context, resources []string, duration time.Duration, settings Settings, routine func(ctx context.Context) error) error {
	if settings.AutomaticExtensionThreshold > duration-100*time.Millisecond {
		return errors.New("redlock: a lock duration must be at least 100ms greater than the automaticExtensionThreshold setting")
	}
	lock, err := r.AcquireWith(ctx, resources, duration, settings)
	if err != nil {
		return err
	}

	routineCtx, cancel := context.WithCancelCause(ctx)
	var extender sync.WaitGroup
	stop := make(chan struct{})
	extender.Go(func() {
		for {
			wait := time.Until(lock.expiration) - settings.AutomaticExtensionThreshold
			select {
			case <-stop:
				return
			case <-time.After(max(wait, 0)):
			}
			// The release below must still run after ctx ends, so extension uses its own context.
			if err := lock.Extend(context.WithoutCancel(ctx), duration); err != nil {
				if lock.expiration.After(time.Now()) {
					continue
				}
				cancel(err)
				return
			}
		}
	})

	routineErr := routine(routineCtx)
	close(stop)
	extender.Wait()
	cancel(nil)
	releaseErr := lock.Release(context.WithoutCancel(ctx))
	if routineErr != nil {
		return routineErr
	}
	return releaseErr
}

func (r *Redlock) execute(ctx context.Context, script string, keys []string, args []any, settings Settings) (int64, error) {
	var lastErr error
	attempts := 0
	for {
		attempts++
		n, err := r.client.Eval(ctx, script, keys, args...).Int64()
		switch {
		case err != nil:
			lastErr = err
		case n != int64(len(keys)) && script != releaseScript:
			lastErr = ErrResourceLocked
		default:
			return n, nil
		}
		if settings.RetryCount != -1 && attempts > settings.RetryCount {
			return 0, &ExecutionError{Attempts: attempts, Err: lastErr}
		}
		delay := settings.RetryDelay + jitter(settings.RetryJitter)
		select {
		case <-ctx.Done():
			return 0, &ExecutionError{Attempts: attempts, Err: errors.Join(lastErr, ctx.Err())}
		case <-time.After(max(delay, 0)):
		}
	}
}

func jitter(spread time.Duration) time.Duration {
	if spread <= 0 {
		return 0
	}
	n, err := rand.Int(rand.Reader, big.NewInt(int64(2*spread)))
	if err != nil {
		return 0
	}
	return time.Duration(n.Int64()) - spread
}

func randomValue() (string, error) {
	buf := make([]byte, 16)
	if _, err := rand.Read(buf); err != nil {
		return "", fmt.Errorf("redlock: generating lock value: %w", err)
	}
	return hex.EncodeToString(buf), nil
}
