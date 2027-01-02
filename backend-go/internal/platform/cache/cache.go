// Package cache is cache-aside over the key store. The loader is always the source of truth: a
// key store failure or an unreadable cached value is logged and treated as a miss, never returned.
//
// Values are stored as JSON, so T's json tags are the cache format shared with other pods.
package cache

import (
	"context"
	"encoding/json"
	"log/slog"
	"time"
)

// Store is the part of the key store the cache uses.
type Store interface {
	LookupItem(ctx context.Context, key string) (value string, found bool, err error)
	SetItemWithExpiry(ctx context.Context, key string, expiry time.Duration, value string) error
}

// Cache reads and writes through a Store, logging failures instead of returning them.
type Cache struct {
	store    Store
	logger   *slog.Logger
	observer Observer
}

// New returns a Cache. observer may be nil.
func New(store Store, logger *slog.Logger, observer Observer) *Cache {
	if observer == nil {
		observer = noObserver{}
	}
	return &Cache{store: store, logger: logger, observer: observer}
}

func (c *Cache) get(ctx context.Context, key, failure string) (string, bool) {
	value, found, err := c.store.LookupItem(ctx, key)
	if err != nil {
		c.logger.WarnContext(ctx, failure, "key", key, "err", err)
		return "", false
	}
	return value, found
}

func (c *Cache) set(ctx context.Context, key string, ttl time.Duration, value, failure string) {
	if err := c.store.SetItemWithExpiry(ctx, key, ttl, value); err != nil {
		c.logger.WarnContext(ctx, failure, "key", key, "err", err)
	}
}

// Entry describes one cached value for Get.
type Entry[T any] struct {
	Key string
	// TTL is how long a loaded value is cached.
	TTL time.Duration
	// TTLFor, when set, replaces TTL with one computed from the loaded value (for example to stop
	// at the value's own expiry). It is not called on a hit.
	TTLFor func(value T) time.Duration
	// Load fetches the value on a miss. Its error is returned as is and nothing is cached.
	Load func(ctx context.Context) (T, error)
	// Check, when set, runs on a cached value after decoding and may fix it up in place. An error
	// makes the cached value a miss.
	Check func(value *T) error
}

// Get returns the cached value for e.Key, loading and caching it on a miss.
func Get[T any](ctx context.Context, c *Cache, e Entry[T]) (T, error) {
	if raw, found := c.get(ctx, e.Key, "cache: read failed, loading instead"); found {
		var cached T
		if err := decode(raw, &cached, e.Check); err == nil {
			return cached, nil
		} else {
			c.logger.WarnContext(ctx, "cache: cached value unreadable, loading instead", "key", e.Key, "err", err)
		}
	}

	value, err := e.Load(ctx)
	if err != nil {
		return value, err
	}

	ttl := e.TTL
	if e.TTLFor != nil {
		ttl = e.TTLFor(value)
	}
	encoded, err := json.Marshal(value)
	if err != nil {
		c.logger.WarnContext(ctx, "cache: value not encodable, not cached", "key", e.Key, "err", err)
		return value, nil
	}
	c.set(ctx, e.Key, ttl, string(encoded), "cache: write failed")
	return value, nil
}

func decode[T any](raw string, into *T, check func(*T) error) error {
	if err := json.Unmarshal([]byte(raw), into); err != nil {
		return err
	}
	if check != nil {
		return check(into)
	}
	return nil
}

// TTLReader is the part of the key store RemainingTTL uses.
type TTLReader interface {
	TTL(ctx context.Context, key string) (int64, error)
}

// RemainingTTL returns the seconds key has left, or -1 when it is missing, has no expiry, or the
// key store cannot be read.
func RemainingTTL(ctx context.Context, store TTLReader, logger *slog.Logger, key string) int64 {
	remaining, err := store.TTL(ctx, key)
	if err != nil {
		logger.WarnContext(ctx, "cache: failed to read TTL", "key", key, "err", err)
		return -1
	}
	if remaining < 0 {
		return -1
	}
	return remaining
}
