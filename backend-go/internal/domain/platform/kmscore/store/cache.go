package store

import (
	"context"
	"log/slog"
	"time"

	"github.com/infisical/api/internal/domain/platform/kmscore/models"
	"github.com/infisical/api/internal/platform/errutil"
)

const (
	projectDataKeyCacheTTL = 5 * time.Minute
	evictAttempts          = 3
)

// ProjectDataKeyCacheKey is frozen: TS pods share the entries during a rolling deploy.
func ProjectDataKeyCacheKey(projectID string) string {
	return "kms-project-sm-material:" + projectID
}

// CacheBackend is the part of the key-value store the cache needs.
type CacheBackend interface {
	GetItem(ctx context.Context, key string) (string, error)
	SetItemWithExpiry(ctx context.Context, key string, expiry time.Duration, value string) error
	DeleteItem(ctx context.Context, key string) (int64, error)
}

// ProjectDataKeyCache keeps a project's wrapped data key so the hot secret
// paths skip Postgres. Never call it inside a transaction: an entry written
// before commit could outlive a rollback.
type ProjectDataKeyCache struct {
	backend CacheBackend
	logger  *slog.Logger
	// retryDelay is the base wait between evict attempts.
	retryDelay time.Duration
}

func NewProjectDataKeyCache(backend CacheBackend, logger *slog.Logger) *ProjectDataKeyCache {
	return &ProjectDataKeyCache{backend: backend, logger: logger, retryDelay: 100 * time.Millisecond}
}

// Get returns nil on a miss. A failed read is a miss: the caller falls back to Postgres.
func (c *ProjectDataKeyCache) Get(ctx context.Context, projectID string) *models.EncryptedDataKey {
	raw, err := c.backend.GetItem(ctx, ProjectDataKeyCacheKey(projectID))
	if err != nil {
		c.logger.WarnContext(ctx, "KMS: project data key cache read failed", slog.String("projectId", projectID), slog.Any("err", err))
		return nil
	}
	if raw == "" {
		return nil
	}
	return models.EncryptedDataKeyFromCacheJSON([]byte(raw))
}

// Set is best effort: a failed write only costs the next reader a query.
func (c *ProjectDataKeyCache) Set(ctx context.Context, projectID string, key models.EncryptedDataKey) {
	payload, err := key.CacheJSON()
	if err == nil {
		err = c.backend.SetItemWithExpiry(ctx, ProjectDataKeyCacheKey(projectID), projectDataKeyCacheTTL, string(payload))
	}
	if err != nil {
		c.logger.WarnContext(ctx, "KMS: project data key cache write failed", slog.String("projectId", projectID), slog.Any("err", err))
	}
}

// Evict must succeed: a stale entry would keep handing out the data key of a
// KMS key the project no longer uses.
func (c *ProjectDataKeyCache) Evict(ctx context.Context, projectID string) error {
	var err error
	for attempt := 1; attempt <= evictAttempts; attempt++ {
		if _, err = c.backend.DeleteItem(ctx, ProjectDataKeyCacheKey(projectID)); err == nil {
			return nil
		}
		if attempt == evictAttempts {
			break
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(c.retryDelay * time.Duration(attempt)):
		}
	}
	return errutil.InternalServer("Failed to clear the project's cached KMS key. Retry the request.").
		WithErrf("kmscore.ProjectDataKeyCache.Evict(projectId=%s): %w", projectID, err)
}
