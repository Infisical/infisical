// Package store reads the free tier's monthly count, kept in the key store per root organization and month
// (backend/src/domains/agent-vault/agent-vault/ee/data-access/free-usage-cache.ts).
package store

import (
	"context"
	"fmt"
	"strconv"
	"time"

	"github.com/infisical/api/internal/domain/agentvault/access/models"
)

// FreeUsageCache reads the month's brokered-request count.
type FreeUsageCache interface {
	Read(ctx context.Context, rootOrgID string, at time.Time) (int, error)
}

type KeyReader interface {
	LookupItem(ctx context.Context, key string) (string, bool, error)
}

func MonthKey(rootOrgID string, month models.UsageMonth) string {
	return fmt.Sprintf("agent-vault-free-usage-%s-%s", rootOrgID, month.Key())
}

type keyStoreCache struct{ keys KeyReader }

func NewFreeUsageCache(keys KeyReader) FreeUsageCache { return keyStoreCache{keys: keys} }

func (c keyStoreCache) Read(ctx context.Context, rootOrgID string, at time.Time) (int, error) {
	raw, found, err := c.keys.LookupItem(ctx, MonthKey(rootOrgID, models.MonthOf(at)))
	if err != nil || !found {
		return 0, err
	}
	return strconv.Atoi(raw)
}
