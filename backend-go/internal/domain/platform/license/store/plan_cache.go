package store

import (
	"context"
	"encoding/json"
	"fmt"
	"math/rand/v2"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/platform/keystore"
)

const (
	planTTL = 30 * time.Minute
	// The background refresh starts this long before the plan expires, jittered so orgs don't refresh together.
	planRefreshAhead       = 10 * time.Minute
	planRefreshAheadJitter = time.Minute
	// Covers Stripe reconciling a billing change.
	passThroughTTL = 3 * time.Minute
	// Hosted checkout only applies once the customer finishes it, which can take minutes.
	passThroughCheckoutTTL = 15 * time.Minute
	revalidateLockTTL      = 10 * time.Second

	// refreshAtField sits beside the plan's features rather than wrapping them, so a pod of the
	// previous release still reads the value as a plan.
	refreshAtField = "refreshAt"
)

func planKey(rootOrgID string) string        { return "infisical-cloud-plan-" + rootOrgID }
func passThroughKey(rootOrgID string) string { return "license-cache-passthrough-" + rootOrgID }
func revalidateLockKey(rootOrgID string) string {
	return "license-cache-revalidate-lock-" + rootOrgID
}

// CachedPlan is what the cache holds for a root org.
type CachedPlan struct {
	// Plan is nil when nothing is cached.
	Plan *models.Plan
	// PassThrough is set after a billing change the License Server may not have applied yet.
	PassThrough bool
	// Stale means the plan is past its refresh time but not yet expired.
	Stale bool
}

// NeedsRefresh says whether a cached plan should be refreshed in the background while it is served.
func (c CachedPlan) NeedsRefresh() bool {
	return c.Plan != nil && (c.PassThrough || c.Stale)
}

// PlanCache keeps cloud plans under their root org, since the License Server answers for the root.
type PlanCache struct {
	keyStore keystore.KeyStore
	now      func() time.Time
}

func NewPlanCache(keyStore keystore.KeyStore, now func() time.Time) *PlanCache {
	return &PlanCache{keyStore: keyStore, now: now}
}

func (c *PlanCache) Read(ctx context.Context, rootOrgID string) (CachedPlan, error) {
	raw, err := c.keyStore.GetItem(ctx, planKey(rootOrgID))
	if err != nil {
		return CachedPlan{}, fmt.Errorf("PlanCache.Read(rootOrgID=%s): %w", rootOrgID, err)
	}
	marker, err := c.keyStore.GetItem(ctx, passThroughKey(rootOrgID))
	if err != nil {
		return CachedPlan{}, fmt.Errorf("PlanCache.Read(rootOrgID=%s): %w", rootOrgID, err)
	}
	cached := CachedPlan{Plan: nil, PassThrough: marker != "", Stale: false}
	if raw == "" {
		return cached, nil
	}

	var features map[string]any
	if err := json.Unmarshal([]byte(raw), &features); err != nil {
		return CachedPlan{}, fmt.Errorf("PlanCache.Read(rootOrgID=%s): %w", rootOrgID, err)
	}
	// A value without a refresh time was written by an older release and is due.
	refreshAtMillis, _ := features[refreshAtField].(float64)
	delete(features, refreshAtField)
	plan, err := models.RestorePlan(features)
	if err != nil {
		return CachedPlan{}, fmt.Errorf("PlanCache.Read(rootOrgID=%s): %w", rootOrgID, err)
	}
	cached.Plan = plan
	cached.Stale = int64(refreshAtMillis) <= c.now().UnixMilli()
	return cached, nil
}

func (c *PlanCache) Write(ctx context.Context, rootOrgID string, plan *models.Plan) error {
	jitter := time.Duration(rand.Int64N(int64(2*planRefreshAheadJitter))) - planRefreshAheadJitter
	refreshIn := planTTL - (planRefreshAhead + jitter)

	value := plan.Features()
	value[refreshAtField] = c.now().Add(refreshIn).UnixMilli()
	raw, err := json.Marshal(value)
	if err != nil {
		return fmt.Errorf("PlanCache.Write(rootOrgID=%s): %w", rootOrgID, err)
	}
	if err := c.keyStore.SetItemWithExpiry(ctx, planKey(rootOrgID), planTTL, string(raw)); err != nil {
		return fmt.Errorf("PlanCache.Write(rootOrgID=%s): %w", rootOrgID, err)
	}
	return nil
}

// MarkForRevalidation keeps reads serving the cached plan while a background refresh catches up:
// the License Server settles a billing change asynchronously.
func (c *PlanCache) MarkForRevalidation(ctx context.Context, rootOrgID string, checkout bool) error {
	ttl := passThroughTTL
	if checkout {
		ttl = passThroughCheckoutTTL
	}
	if err := c.keyStore.SetItemWithExpiry(ctx, passThroughKey(rootOrgID), ttl, "1"); err != nil {
		return fmt.Errorf("PlanCache.MarkForRevalidation(rootOrgID=%s): %w", rootOrgID, err)
	}
	return nil
}

func (c *PlanCache) Delete(ctx context.Context, rootOrgID string) error {
	if _, err := c.keyStore.DeleteItem(ctx, planKey(rootOrgID)); err != nil {
		return fmt.Errorf("PlanCache.Delete(rootOrgID=%s): %w", rootOrgID, err)
	}
	return nil
}

// AcquireRevalidateLock lets one caller at a time refresh a root org's plan. The lock is never
// released; it expires on its own.
func (c *PlanCache) AcquireRevalidateLock(ctx context.Context, rootOrgID string) (bool, error) {
	acquired, err := c.keyStore.SetItemWithExpiryNX(ctx, revalidateLockKey(rootOrgID), revalidateLockTTL, uuid.NewString())
	if err != nil {
		return false, fmt.Errorf("PlanCache.AcquireRevalidateLock(rootOrgID=%s): %w", rootOrgID, err)
	}
	return acquired, nil
}
