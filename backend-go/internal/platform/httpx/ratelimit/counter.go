package ratelimit

import (
	"context"
	"sync"
	"time"

	"github.com/redis/go-redis/v9"
)

// Counter is a fixed-window counter: the window starts at a key's first increment
// and the key disappears when the window ends.
type Counter interface {
	// Increment adds by to key and returns the new total and the time left in its window.
	Increment(ctx context.Context, key string, by int64, window time.Duration) (total int64, ttl time.Duration, err error)
}

var incrementScript = redis.NewScript(`
local total = redis.call("INCRBY", KEYS[1], ARGV[1])
local ttl = redis.call("PTTL", KEYS[1])
if ttl < 0 then
  redis.call("PEXPIRE", KEYS[1], ARGV[2])
  ttl = tonumber(ARGV[2])
end
return {total, ttl}
`)

type redisCounter struct{ client redis.UniversalClient }

func NewRedisCounter(client redis.UniversalClient) Counter { return &redisCounter{client: client} }

func (c *redisCounter) Increment(ctx context.Context, key string, by int64, window time.Duration) (int64, time.Duration, error) {
	result, err := incrementScript.Run(ctx, c.client, []string{key}, by, window.Milliseconds()).Int64Slice()
	if err != nil {
		return 0, 0, err
	}
	return result[0], time.Duration(result[1]) * time.Millisecond, nil
}

// MemoryCounter is the Counter for tests and single-process use.
type MemoryCounter struct {
	mu      sync.Mutex
	windows map[string]*memoryWindow
	// Now is replaceable in tests.
	Now func() time.Time
	// Err, when set, fails every Increment.
	Err error
}

type memoryWindow struct {
	total int64
	ends  time.Time
}

func NewMemoryCounter() *MemoryCounter {
	return &MemoryCounter{windows: map[string]*memoryWindow{}, Now: time.Now}
}

func (c *MemoryCounter) Increment(_ context.Context, key string, by int64, window time.Duration) (int64, time.Duration, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.Err != nil {
		return 0, 0, c.Err
	}
	now := c.Now()
	current, ok := c.windows[key]
	if !ok || !now.Before(current.ends) {
		current = &memoryWindow{ends: now.Add(window)}
		c.windows[key] = current
	}
	current.total += by
	return current.total, current.ends.Sub(now), nil
}

// Total returns the current total of key, 0 when its window has ended.
func (c *MemoryCounter) Total(key string) int64 {
	c.mu.Lock()
	defer c.mu.Unlock()
	current, ok := c.windows[key]
	if !ok || !c.Now().Before(current.ends) {
		return 0
	}
	return current.total
}
