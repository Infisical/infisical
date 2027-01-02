package codesigningtest

import (
	"context"
	"sync"
	"time"
)

// FakeCache is an in-memory service.ActivityCache that ignores expiry.
type FakeCache struct {
	mu    sync.Mutex
	items map[string]string
}

func NewFakeCache() *FakeCache { return &FakeCache{items: map[string]string{}} }

func (c *FakeCache) GetItem(_ context.Context, key string) (string, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.items[key], nil
}

func (c *FakeCache) SetItemWithExpiry(_ context.Context, key string, _ time.Duration, value string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.items[key] = value
	return nil
}

// Keys lists the cached keys.
func (c *FakeCache) Keys() []string {
	c.mu.Lock()
	defer c.mu.Unlock()
	keys := make([]string, 0, len(c.items))
	for k := range c.items {
		keys = append(keys, k)
	}
	return keys
}
