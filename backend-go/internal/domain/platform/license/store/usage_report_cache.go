package store

import (
	"context"
	"fmt"
	"math/rand/v2"
	"strconv"
	"time"

	"github.com/infisical/api/internal/platform/keystore"
)

const (
	reconcileInterval       = 6 * time.Hour
	reconcileIntervalJitter = 30 * time.Minute
	lastReportedTTL         = 7 * 24 * time.Hour
)

func reconcileMarkerKey(orgID string) string { return "license-usage-reconcile-" + orgID }
func lastReportedKey(reportOrgID, meterKey string) string {
	return "license-usage-last-reported-" + reportOrgID + "-" + meterKey
}

// UsageReportCache remembers what was last reported, so unchanged values are not resent.
type UsageReportCache struct {
	keyStore keystore.KeyStore
}

func NewUsageReportCache(keyStore keystore.KeyStore) *UsageReportCache {
	return &UsageReportCache{keyStore: keyStore}
}

// AcquireReconcileMarker succeeds once per interval per org. The jitter keeps a cold start from
// expiring every marker together.
func (c *UsageReportCache) AcquireReconcileMarker(ctx context.Context, orgID string) (bool, error) {
	jitter := time.Duration(rand.Int64N(int64(2*reconcileIntervalJitter))) - reconcileIntervalJitter
	acquired, err := c.keyStore.SetItemWithExpiryNX(ctx, reconcileMarkerKey(orgID), reconcileInterval+jitter, "1")
	if err != nil {
		return false, fmt.Errorf("UsageReportCache.AcquireReconcileMarker(orgID=%s): %w", orgID, err)
	}
	return acquired, nil
}

func (c *UsageReportCache) IsReconciled(ctx context.Context, orgID string) (bool, error) {
	marker, err := c.keyStore.GetItem(ctx, reconcileMarkerKey(orgID))
	if err != nil {
		return false, fmt.Errorf("UsageReportCache.IsReconciled(orgID=%s): %w", orgID, err)
	}
	return marker != "", nil
}

// LastReported returns nil when nothing was reported for the meter yet.
func (c *UsageReportCache) LastReported(ctx context.Context, reportOrgID, meterKey string) (*int, error) {
	raw, err := c.keyStore.GetItem(ctx, lastReportedKey(reportOrgID, meterKey))
	if err != nil {
		return nil, fmt.Errorf("UsageReportCache.LastReported(reportOrgID=%s, meter=%s): %w", reportOrgID, meterKey, err)
	}
	if raw == "" {
		return nil, nil
	}
	value, err := strconv.Atoi(raw)
	if err != nil {
		// An unreadable value is treated as never reported, so the count is sent again.
		return nil, nil //nolint:nilerr // see comment above
	}
	return &value, nil
}

func (c *UsageReportCache) RecordReported(ctx context.Context, reportOrgID, meterKey string, value int) error {
	if err := c.keyStore.SetItemWithExpiry(ctx, lastReportedKey(reportOrgID, meterKey), lastReportedTTL, strconv.Itoa(value)); err != nil {
		return fmt.Errorf("UsageReportCache.RecordReported(reportOrgID=%s, meter=%s): %w", reportOrgID, meterKey, err)
	}
	return nil
}
