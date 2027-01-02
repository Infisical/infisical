package store

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/platform/keystore"
)

func testPlan(t *testing.T) *models.Plan {
	t.Helper()
	plan, err := models.RestorePlan(map[string]any{"slug": "pro", "rbac": true})
	if err != nil {
		t.Fatal(err)
	}
	return plan
}

func TestPlanCache_ReadWrite(t *testing.T) {
	ctx := context.Background()
	keyStore := keystore.NewMemoryKeyStore()
	now := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	cache := NewPlanCache(keyStore, func() time.Time { return now })

	empty, err := cache.Read(ctx, "root")
	if err != nil || empty.Plan != nil || empty.PassThrough || empty.Stale || empty.NeedsRefresh() {
		t.Fatalf("empty cache: %+v, %v", empty, err)
	}

	if err := cache.Write(ctx, "root", testPlan(t)); err != nil {
		t.Fatal(err)
	}
	raw, _ := keyStore.GetItem(ctx, "infisical-cloud-plan-root")
	var stored map[string]any
	if err := json.Unmarshal([]byte(raw), &stored); err != nil {
		t.Fatal(err)
	}
	refreshIn := time.UnixMilli(int64(stored["refreshAt"].(float64))).Sub(now)
	if stored["slug"] != "pro" || refreshIn < 19*time.Minute || refreshIn > 21*time.Minute {
		t.Fatalf("stored %v, refresh in %v", stored, refreshIn)
	}

	fresh, err := cache.Read(ctx, "root")
	if err != nil || fresh.Plan == nil || !fresh.Plan.Has(models.FeatureRbac) || fresh.Stale || fresh.NeedsRefresh() {
		t.Fatalf("fresh: %+v, %v", fresh, err)
	}
	if _, leaked := fresh.Plan.Features()["refreshAt"]; leaked {
		t.Fatal("refreshAt must not become a plan feature")
	}

	now = now.Add(22 * time.Minute)
	stale, _ := cache.Read(ctx, "root")
	if stale.Plan == nil || !stale.Stale || !stale.NeedsRefresh() {
		t.Fatalf("past its refresh time: %+v", stale)
	}
}

func TestPlanCache_ValueFromOlderReleaseIsStale(t *testing.T) {
	ctx := context.Background()
	keyStore := keystore.NewMemoryKeyStore()
	_ = keyStore.SetItem(ctx, "infisical-cloud-plan-root", `{"slug":"pro"}`)
	cached, err := NewPlanCache(keyStore, time.Now).Read(ctx, "root")
	if err != nil || cached.Plan.Slug() != "pro" || !cached.Stale {
		t.Fatalf("got %+v, %v", cached, err)
	}
}

func TestPlanCache_MarkDeleteAndLock(t *testing.T) {
	ctx := context.Background()
	keyStore := keystore.NewMemoryKeyStore()
	cache := NewPlanCache(keyStore, time.Now)
	_ = cache.Write(ctx, "root", testPlan(t))

	if err := cache.MarkForRevalidation(ctx, "root", false); err != nil {
		t.Fatal(err)
	}
	marked, _ := cache.Read(ctx, "root")
	if !marked.PassThrough || !marked.NeedsRefresh() {
		t.Fatalf("marked: %+v", marked)
	}

	first, _ := cache.AcquireRevalidateLock(ctx, "root")
	second, _ := cache.AcquireRevalidateLock(ctx, "root")
	other, _ := cache.AcquireRevalidateLock(ctx, "other-root")
	if !first || second || !other {
		t.Fatalf("lock: %v %v %v", first, second, other)
	}

	if err := cache.Delete(ctx, "root"); err != nil {
		t.Fatal(err)
	}
	deleted, _ := cache.Read(ctx, "root")
	if deleted.Plan != nil || !deleted.PassThrough || deleted.NeedsRefresh() {
		t.Fatalf("deleted: %+v", deleted)
	}
}

func TestUsageReportCache(t *testing.T) {
	ctx := context.Background()
	keyStore := keystore.NewMemoryKeyStore()
	cache := NewUsageReportCache(keyStore)

	if reconciled, _ := cache.IsReconciled(ctx, "org"); reconciled {
		t.Fatal("nothing reconciled yet")
	}
	first, _ := cache.AcquireReconcileMarker(ctx, "org")
	second, _ := cache.AcquireReconcileMarker(ctx, "org")
	reconciled, _ := cache.IsReconciled(ctx, "org")
	if !first || second || !reconciled {
		t.Fatalf("marker: %v %v %v", first, second, reconciled)
	}

	if last, err := cache.LastReported(ctx, "org", "identities"); last != nil || err != nil {
		t.Fatalf("got %v, %v", last, err)
	}
	if err := cache.RecordReported(ctx, "org", "identities", 0); err != nil {
		t.Fatal(err)
	}
	if last, _ := cache.LastReported(ctx, "org", "identities"); last == nil || *last != 0 {
		t.Fatalf("a reported zero must be remembered, got %v", last)
	}
	if raw, _ := keyStore.GetItem(ctx, "license-usage-last-reported-org-identities"); raw != "0" {
		t.Fatalf("stored %q", raw)
	}
}
