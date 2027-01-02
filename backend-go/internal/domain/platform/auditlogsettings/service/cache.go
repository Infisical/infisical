package service

import (
	"context"
	"encoding/json"
	"log/slog"
	"time"

	"github.com/infisical/api/internal/domain/platform/auditlogsettings/models"
	auditlog "github.com/infisical/api/internal/platform/audit"
)

// Pods of the TypeScript backend read and write the same cache entries, so the keys, the TTL and
// the JSON must not change.
const cacheTTL = 600 * time.Second

func orgCacheKey(orgID string) string { return "audit-log-settings-org-" + orgID }
func projectCacheKey(orgID, projectID string) string {
	return "audit-log-settings-project-" + orgID + "-" + projectID
}

type cachedOrg struct {
	Overrides                   map[auditlog.EventClass]bool `json:"overrides"`
	ShouldUseNewPrivilegeSystem bool                         `json:"shouldUseNewPrivilegeSystem"`
}

type settingsCache struct {
	logger *slog.Logger
	store  Cache
}

func newSettingsCache(logger *slog.Logger, store Cache) settingsCache {
	return settingsCache{logger: logger.With(slog.String("service", "auditlogsettings")), store: store}
}

func (s settingsCache) invalidate(ctx context.Context, scope models.Scope) {
	key := orgCacheKey(scope.OrgID)
	if scope.ProjectID != "" {
		key = projectCacheKey(scope.OrgID, scope.ProjectID)
	}
	if _, err := s.store.DeleteItem(ctx, key); err != nil {
		s.logger.WarnContext(ctx, "audit-log-settings: failed to invalidate cached settings", slog.String("key", key), slog.Any("error", err))
	}
}

// readCache returns false when the entry is absent or the cache is unreachable; a corrupt entry is an error.
func (s settingsCache) read(ctx context.Context, key string, into any) (bool, error) {
	cached, err := s.store.GetItem(ctx, key)
	if err != nil {
		s.logger.WarnContext(ctx, "audit-log-settings: failed to read cached settings", slog.String("key", key), slog.Any("error", err))
		return false, nil
	}
	if cached == "" {
		return false, nil
	}
	if err := json.Unmarshal([]byte(cached), into); err != nil {
		return false, err
	}
	return true, nil
}

func (s settingsCache) write(ctx context.Context, key string, value any) {
	encoded, err := json.Marshal(value)
	if err == nil {
		err = s.store.SetItemWithExpiry(ctx, key, cacheTTL, string(encoded))
	}
	if err != nil {
		s.logger.WarnContext(ctx, "audit-log-settings: failed to cache settings", slog.String("key", key), slog.Any("error", err))
	}
}
