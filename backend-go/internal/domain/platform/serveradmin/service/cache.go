// Package service holds the server admin console's instance-wide operations.
// Spec: backend/src/services/super-admin/invalidate-cache-queue.ts.
package service

import (
	"context"
	"log/slog"
	"time"

	"github.com/infisical/api/internal/platform/keystore"
)

// CacheType is what an admin asks to invalidate.
type CacheType string

const (
	CacheAll     CacheType = "all"
	CacheSecrets CacheType = "secrets"
)

// InvalidateCacheJob is the queued job, in the { data: { type } } shape the TS workers read.
type InvalidateCacheJob struct {
	Data struct {
		Type CacheType `json:"type"`
	} `json:"data"`
}

type KeyStore interface {
	GetItem(ctx context.Context, key string) (string, error)
	SetItemWithExpiry(ctx context.Context, key string, expiry time.Duration, value string) error
	DeleteItem(ctx context.Context, key string) (int64, error)
	DeleteItemsByPattern(ctx context.Context, opts keystore.DeleteByPatternOptions) (int64, error)
}

// InvalidateCacheQueue queues at most one pending job per cache type.
type InvalidateCacheQueue interface {
	EnqueueInvalidateCache(ctx context.Context, job InvalidateCacheJob) error
}

type CacheDeps struct {
	KeyStore KeyStore
	Queue    InvalidateCacheQueue
}

type CacheInvalidation struct {
	logger *slog.Logger
	deps   *CacheDeps
}

func NewCacheInvalidation(_ context.Context, logger *slog.Logger, deps *CacheDeps) *CacheInvalidation {
	return &CacheInvalidation{logger: logger, deps: deps}
}

func (c *CacheInvalidation) Invalidate(ctx context.Context, cacheType CacheType) error {
	var job InvalidateCacheJob
	job.Data.Type = cacheType
	return c.deps.Queue.EnqueueInvalidateCache(ctx, job)
}

func (c *CacheInvalidation) IsInvalidating(ctx context.Context) (bool, error) {
	value, err := c.deps.KeyStore.GetItem(ctx, keystore.PrefixInvalidatingCache)
	if err != nil {
		return false, err
	}
	return value != "", nil
}

// HandleInvalidate runs the queued job. The marker expires on its own in case the worker dies mid-way.
func (c *CacheInvalidation) HandleInvalidate(ctx context.Context, job InvalidateCacheJob) error {
	if err := c.invalidate(ctx, job.Data.Type); err != nil {
		c.logger.ErrorContext(ctx, "Failed to invalidate cache", slog.Any("error", err))
	}
	if _, err := c.deps.KeyStore.DeleteItem(ctx, keystore.PrefixInvalidatingCache); err != nil {
		c.logger.ErrorContext(ctx, "Failed to clear the cache invalidation marker", slog.Any("error", err))
	}
	return nil
}

func (c *CacheInvalidation) invalidate(ctx context.Context, cacheType CacheType) error {
	if err := c.deps.KeyStore.SetItemWithExpiry(ctx, keystore.PrefixInvalidatingCache, keystore.TTLInvalidatingCache, "true"); err != nil {
		return err
	}
	switch cacheType {
	case CacheAll, CacheSecrets:
		_, err := c.deps.KeyStore.DeleteItemsByPattern(ctx, keystore.DeleteByPatternOptions{Pattern: keystore.PrefixSecretManagerCachePattern})
		return err
	}
	return nil
}
