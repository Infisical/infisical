package service_test

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"testing"
	"time"

	"github.com/infisical/api/internal/domain/platform/license/licenseserver"
	"github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/domain/platform/license/service"
	"github.com/infisical/api/internal/domain/platform/license/store"
	licensetest "github.com/infisical/api/internal/domain/platform/license/testing"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/keystore"
)

type harness struct {
	license  *service.Service
	metering *service.Metering
	reporter *service.Reporter
	policy   *licensetest.FakePolicy
	orgs     *licensetest.FakeOrgDirectory
	server   *licensetest.FakeLicenseServer
	jobs     *licensetest.FakeJobQueue
	keys     *keystore.MemoryKeyStore
	plans    *store.PlanCache
	now      time.Time
}

func proPlan() *models.Plan {
	return licensetest.Plan(map[string]any{"slug": "pro", "rbac": true})
}

func newHarness(t *testing.T, instanceType models.InstanceType) *harness {
	t.Helper()
	h := &harness{
		policy: &licensetest.FakePolicy{},
		orgs:   &licensetest.FakeOrgDirectory{Roots: map[string]string{"root": "root", "sub": "root"}, Users: 3, Identities: 2},
		server: &licensetest.FakeLicenseServer{},
		jobs:   &licensetest.FakeJobQueue{},
		keys:   keystore.NewMemoryKeyStore(),
		now:    time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC),
	}
	h.plans = store.NewPlanCache(h.keys, func() time.Time { return h.now })
	instance := licensetest.Instance(instanceType, map[string]any{"slug": "enterprise", "rbac": true})
	h.license, h.metering, h.reporter = service.New(context.Background(), slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{
		Instance: instance, Policy: h.policy, Plans: h.plans, Orgs: h.orgs, OrgCloser: h.server,
		UsageSink: h.server, UsageReport: store.NewUsageReportCache(h.keys), Jobs: h.jobs,
	})
	t.Cleanup(h.license.Wait)
	return h
}

func TestGetPlan_SelfHostedServesTheInstanceLicense(t *testing.T) {
	h := newHarness(t, models.InstanceTypeEnterpriseOnPrem)
	plan := h.license.GetPlan(context.Background(), "any-org")
	if !plan.Has(models.FeatureRbac) || h.policy.FetchCount() != 0 {
		t.Fatalf("plan %v, fetches %d", plan.Features(), h.policy.FetchCount())
	}
	if limit := h.license.GetResourceLimits(context.Background(), "any-org").Max(models.ResourceTagsPerProject); limit != nil {
		t.Fatalf("self-hosted is uncapped, got %d", *limit)
	}
}

func TestGetPlan_CloudFetchesOnceThenServesTheCache(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t, models.InstanceTypeCloud)
	h.policy.SetPlan("root", proPlan())

	if plan := h.license.GetPlan(ctx, "root"); plan.Slug() != "pro" {
		t.Fatalf("slug %q", plan.Slug())
	}
	if plan := h.license.GetPlan(ctx, "sub"); plan.Slug() != "pro" {
		t.Fatalf("a sub-org gets its root's plan, got %q", plan.Slug())
	}
	if h.policy.FetchCount() != 1 || h.policy.Fetches[0] != "root" {
		t.Fatalf("fetches %v", h.policy.Fetches)
	}
}

func TestGetPlan_FreePlanIsNeverCached(t *testing.T) {
	ctx := context.Background()
	t.Run("unknown org", func(t *testing.T) {
		h := newHarness(t, models.InstanceTypeCloud)
		if plan := h.license.GetPlan(ctx, "ghost"); plan.IsPaid() || h.policy.FetchCount() != 0 {
			t.Fatalf("paid %v fetches %d", plan.IsPaid(), h.policy.FetchCount())
		}
	})
	t.Run("License Server failure", func(t *testing.T) {
		h := newHarness(t, models.InstanceTypeCloud)
		h.policy.SetPlan("root", proPlan())
		h.policy.FetchErr = licensetest.ErrUnavailable
		if plan := h.license.GetPlan(ctx, "root"); plan.IsPaid() {
			t.Fatal("want the free plan")
		}
		if cached, _ := h.plans.Read(ctx, "root"); cached.Plan != nil {
			t.Fatal("the free plan must not be cached")
		}
		h.policy.FetchErr = nil
		if plan := h.license.GetPlan(ctx, "root"); plan.Slug() != "pro" {
			t.Fatal("the next read must fetch again")
		}
	})
	t.Run("org directory failure", func(t *testing.T) {
		h := newHarness(t, models.InstanceTypeCloud)
		h.orgs.Err = licensetest.ErrUnavailable
		if plan := h.license.GetPlan(ctx, "root"); plan.IsPaid() {
			t.Fatal("want the free plan")
		}
	})
}

func TestGetPlan_StalePlanIsServedWhileRefreshedOnce(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t, models.InstanceTypeCloud)
	h.policy.SetPlan("root", proPlan())
	h.license.GetPlan(ctx, "root")

	h.policy.SetPlan("root", licensetest.Plan(map[string]any{"slug": "enterprise"}))
	h.now = h.now.Add(25 * time.Minute)
	if plan := h.license.GetPlan(ctx, "root"); plan.Slug() != "pro" {
		t.Fatalf("the stale plan is served while it refreshes, got %q", plan.Slug())
	}
	h.license.Wait()
	if h.policy.FetchCount() != 2 {
		t.Fatalf("fetches %d", h.policy.FetchCount())
	}
	if plan := h.license.GetPlan(ctx, "root"); plan.Slug() != "enterprise" {
		t.Fatalf("after the refresh: %q", plan.Slug())
	}
}

func TestGetPlan_FailedBackgroundRefreshKeepsTheCachedPlan(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t, models.InstanceTypeCloud)
	h.policy.SetPlan("root", proPlan())
	h.license.GetPlan(ctx, "root")

	h.policy.FetchErr = licensetest.ErrUnavailable
	h.now = h.now.Add(25 * time.Minute)
	h.license.GetPlan(ctx, "root")
	h.license.Wait()
	if plan := h.license.GetPlan(ctx, "root"); plan.Slug() != "pro" {
		t.Fatalf("got %q", plan.Slug())
	}
}

func TestRefreshPlanAfterBillingChange_MarksWithoutReplacing(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t, models.InstanceTypeCloud)
	h.policy.SetPlan("root", proPlan())
	h.license.GetPlan(ctx, "root")
	h.policy.SetPlan("root", licensetest.Plan(map[string]any{"slug": "enterprise"}))

	h.license.RefreshPlanAfterBillingChange(ctx, "sub", false)
	if h.policy.FetchCount() != 1 {
		t.Fatal("a billing change must not fetch synchronously")
	}
	if plan := h.license.GetPlan(ctx, "root"); plan.Slug() != "pro" {
		t.Fatalf("the cached plan is served first, got %q", plan.Slug())
	}
	h.license.Wait()
	if plan := h.license.GetPlan(ctx, "root"); plan.Slug() != "enterprise" {
		t.Fatalf("after the background refresh: %q", plan.Slug())
	}
	h.license.Wait()
	if h.policy.FetchCount() != 2 {
		t.Fatalf("the revalidate lock allows one refresh per expiry, fetches %d", h.policy.FetchCount())
	}
}

func TestRefreshPlan(t *testing.T) {
	ctx := context.Background()
	t.Run("cloud replaces the cached plan", func(t *testing.T) {
		h := newHarness(t, models.InstanceTypeCloud)
		h.policy.SetPlan("root", proPlan())
		h.license.GetPlan(ctx, "root")
		h.policy.SetPlan("root", licensetest.Plan(map[string]any{"slug": "enterprise"}))
		if err := h.license.RefreshPlan(ctx, "sub"); err != nil {
			t.Fatal(err)
		}
		if plan := h.license.GetPlan(ctx, "root"); plan.Slug() != "enterprise" {
			t.Fatalf("got %q", plan.Slug())
		}
	})
	t.Run("a License Server failure keeps the current plan and is returned", func(t *testing.T) {
		h := newHarness(t, models.InstanceTypeCloud)
		h.policy.SetPlan("root", proPlan())
		h.license.GetPlan(ctx, "root")
		h.policy.FetchErr = licensetest.ErrUnavailable
		err := h.license.RefreshPlan(ctx, "root")
		var apiErr *errutil.Error
		if !errors.As(err, &apiErr) || apiErr.Status != 500 || apiErr.Name != "RefreshPlan" {
			t.Fatalf("got %v", err)
		}
		if plan := h.license.GetPlan(ctx, "root"); plan.Slug() != "pro" {
			t.Fatalf("the plan must stay, got %q", plan.Slug())
		}
	})
	t.Run("an unknown org is a no-op", func(t *testing.T) {
		h := newHarness(t, models.InstanceTypeCloud)
		if err := h.license.RefreshPlan(ctx, "ghost"); err != nil || h.policy.FetchCount() != 0 {
			t.Fatalf("err %v fetches %d", err, h.policy.FetchCount())
		}
	})
	t.Run("self-hosted refreshes the instance license", func(t *testing.T) {
		h := newHarness(t, models.InstanceTypeEnterpriseOnPrem)
		h.policy.Refreshed = licensetest.Instance(models.InstanceTypeEnterpriseOnPrem, map[string]any{"slug": "enterprise", "rbac": false})
		if err := h.license.RefreshPlan(ctx, "any"); err != nil {
			t.Fatal(err)
		}
		if h.license.GetPlan(ctx, "any").Has(models.FeatureRbac) {
			t.Fatal("the refreshed license must replace the old one")
		}
	})
	t.Run("a failed instance refresh keeps the current license", func(t *testing.T) {
		h := newHarness(t, models.InstanceTypeEnterpriseOnPrem)
		h.policy.RefreshErr = licensetest.ErrUnavailable
		if err := h.license.RefreshInstanceEntitlements(ctx); err == nil {
			t.Fatal("want the failure")
		}
		h.license.BindInstanceLicense(ctx)
		if !h.license.GetPlan(ctx, "any").Has(models.FeatureRbac) || h.policy.Renewals != 1 {
			t.Fatal("the license must stay, and binding must renew the token")
		}
	})
}

func TestCloseDeletedOrg(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t, models.InstanceTypeCloud)
	h.policy.SetPlan("root", proPlan())
	h.license.GetPlan(ctx, "root")

	h.server.Err = licensetest.ErrUnavailable
	if _, err := h.license.CloseDeletedOrg(ctx, "root"); err == nil {
		t.Fatal("want the failure so the caller retries")
	}
	if cached, _ := h.plans.Read(ctx, "root"); cached.Plan == nil {
		t.Fatal("a failed close must leave the cached plan")
	}

	h.server.Err = nil
	if _, err := h.license.CloseDeletedOrg(ctx, "root"); err != nil {
		t.Fatal(err)
	}
	if cached, _ := h.plans.Read(ctx, "root"); cached.Plan != nil || len(h.server.ClosedOrgs) != 1 {
		t.Fatal("the plan must be removed after the License Server closed the org")
	}
}

func TestGetSeatUsage(t *testing.T) {
	ctx := context.Background()
	t.Run("cloud counts the root org's tree", func(t *testing.T) {
		h := newHarness(t, models.InstanceTypeCloud)
		usage, err := h.license.GetSeatUsage(ctx, "sub")
		if err != nil || usage != (models.SeatUsage{MembersUsed: 3, IdentitiesUsed: 5}) {
			t.Fatalf("got %+v, %v", usage, err)
		}
		if orgID, _ := h.orgs.Scopes[0].OrgID(); orgID != "root" {
			t.Fatalf("counted %q", orgID)
		}
		if orgID, _ := h.license.SeatCountScope("sub").OrgID(); orgID != "sub" {
			t.Fatalf("scope %q", orgID)
		}
	})
	t.Run("cloud refuses an unknown org", func(t *testing.T) {
		h := newHarness(t, models.InstanceTypeCloud)
		_, err := h.license.GetSeatUsage(ctx, "ghost")
		var apiErr *errutil.Error
		if !errors.As(err, &apiErr) || apiErr.Status != 404 || apiErr.Message != "Organization with ID 'ghost' not found" {
			t.Fatalf("got %v", err)
		}
	})
	t.Run("self-hosted counts the whole instance", func(t *testing.T) {
		h := newHarness(t, models.InstanceTypeOnPrem)
		if _, err := h.license.GetSeatUsage(ctx, "ghost"); err != nil {
			t.Fatal(err)
		}
		if _, scoped := h.orgs.Scopes[0].OrgID(); scoped {
			t.Fatal("want the whole instance")
		}
		if _, scoped := h.license.SeatCountScope("sub").OrgID(); scoped {
			t.Fatal("want the whole instance")
		}
	})
}

func TestUsageQueue_ReconcileOncePerInterval(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t, models.InstanceTypeCloud)
	h.policy.SetPlan("root", proPlan())
	for range 3 {
		h.license.GetPlan(ctx, "root")
		h.license.Wait()
	}
	jobs := h.jobs.UsageEventJobs()
	if len(jobs) != 2 || jobs[0] != (service.UsageEventJob{OrgID: "root", DimensionKey: "identities"}) || jobs[1].DimensionKey != "user_identities" {
		t.Fatalf("a paid org's meters are resent once per interval, got %+v", jobs)
	}

	free := newHarness(t, models.InstanceTypeCloud)
	free.license.GetPlan(ctx, "root")
	free.license.Wait()
	if len(free.jobs.UsageEventJobs()) != 0 {
		t.Fatal("an unpaid org has nothing to reconcile")
	}
}

func TestMetering(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t, models.InstanceTypeCloud)
	counter := &licensetest.FixedCounter{Of: models.MeterSecretIdentities, Value: 9}
	if err := h.metering.RegisterCounter(counter); err != nil {
		t.Fatal(err)
	}
	if err := h.metering.RegisterCounter(counter); err == nil {
		t.Fatal("a second counter for a meter must be refused")
	}
	if err := h.metering.RegisterCounter(&licensetest.FixedCounter{Of: models.MeterAgentVaultBrokeredRequests}); err == nil {
		t.Fatal("an events meter has nothing to count")
	}

	if value, counted, err := h.metering.CountUsage(ctx, "root", models.MeterSecretIdentities); value != 9 || !counted || err != nil {
		t.Fatalf("got %d %v %v", value, counted, err)
	}
	if _, counted, _ := h.metering.CountUsage(ctx, "root", models.MeterActiveCerts); counted {
		t.Fatal("nothing counts active certs here")
	}

	h.metering.EmitAll(ctx, "root")
	if len(h.jobs.UsageEvents) != 3 {
		t.Fatalf("emitAll queues every counted meter, got %+v", h.jobs.UsageEvents)
	}

	occurredAt := time.Date(2026, 3, 1, 12, 0, 0, 0, time.UTC)
	events := make([]service.MeteringEvent, 0, 1001)
	for range 1001 {
		events = append(events, service.MeteringEvent{EventID: "e", Meter: models.MeterAgentVaultBrokeredRequests, Quantity: 1, OccurredAt: occurredAt})
	}
	h.metering.RecordMeteringEvents(ctx, "root", events)
	if len(h.jobs.Metering) != 2 || len(h.jobs.Metering[0].Events) != 1000 || len(h.jobs.Metering[1].Events) != 1 ||
		h.jobs.Metering[0].Events[0].OccurredAt != "2026-03-01T12:00:00.000Z" {
		t.Fatalf("got %d jobs", len(h.jobs.Metering))
	}

	h.jobs.Err = licensetest.ErrUnavailable
	h.metering.Emit(ctx, "root", models.MeterIdentities) // must not panic or fail the caller

	h.jobs.Err = nil
	h.jobs.UsageEvents = nil
	h.policy.SetPlan("root", proPlan())
	h.metering.SyncSeats(ctx, "sub")
	if len(h.jobs.UsageEvents) == 0 || h.jobs.UsageEvents[0] != (service.UsageEventJob{OrgID: "root", DimensionKey: "user_identities"}) || h.policy.FetchCount() != 1 {
		t.Fatalf("syncSeats reports members at the root and refreshes its plan: %+v", h.jobs.UsageEvents)
	}
}

func TestMetering_DisabledLicenseServerQueuesNothing(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t, models.InstanceTypeCloud)
	h.server.Disabled = true
	h.metering.EmitAll(ctx, "root")
	h.metering.RecordMeteringEvents(ctx, "root", []service.MeteringEvent{{EventID: "e", Meter: models.MeterAgentVaultBrokeredRequests}})
	if len(h.jobs.UsageEvents)+len(h.jobs.Metering) != 0 {
		t.Fatal("nothing may be queued")
	}
}

func TestHandleUsageEvent(t *testing.T) {
	ctx := context.Background()
	job := service.UsageEventJob{OrgID: "sub", DimensionKey: "identities"}

	t.Run("reports a paid org's count once, then skips the unchanged value", func(t *testing.T) {
		h := newHarness(t, models.InstanceTypeCloud)
		h.policy.SetPlan("root", proPlan())
		for range 2 {
			if err := h.reporter.HandleUsageEvent(ctx, job); err != nil {
				t.Fatal(err)
			}
		}
		if len(h.server.Snapshots) != 1 {
			t.Fatalf("snapshots %+v", h.server.Snapshots)
		}
		got := h.server.Snapshots[0]
		if got.OrgID != "sub" || got.Snapshot.Value != 5 || got.Snapshot.Source != licenseserver.UsageSourceCloud {
			t.Fatalf("got %+v", got)
		}
	})
	t.Run("an org-tree meter reports at the root", func(t *testing.T) {
		h := newHarness(t, models.InstanceTypeCloud)
		h.policy.SetPlan("root", proPlan())
		counter := &licensetest.FixedCounter{Of: models.MeterActiveCerts, Value: 4}
		_ = h.metering.RegisterCounter(counter)
		if err := h.reporter.HandleUsageEvent(ctx, service.UsageEventJob{OrgID: "sub", DimensionKey: "active_certs"}); err != nil {
			t.Fatal(err)
		}
		if orgID, _ := counter.Scopes[0].OrgID(); h.server.Snapshots[0].OrgID != "root" || orgID != "root" {
			t.Fatalf("reported at %q, counted %q", h.server.Snapshots[0].OrgID, orgID)
		}
	})
	t.Run("skips an unpaid cloud org", func(t *testing.T) {
		h := newHarness(t, models.InstanceTypeCloud)
		if err := h.reporter.HandleUsageEvent(ctx, job); err != nil || len(h.server.Snapshots) != 0 {
			t.Fatalf("err %v snapshots %d", err, len(h.server.Snapshots))
		}
	})
	t.Run("drops an unknown dimension", func(t *testing.T) {
		h := newHarness(t, models.InstanceTypeOnPrem)
		if err := h.reporter.HandleUsageEvent(ctx, service.UsageEventJob{OrgID: "x", DimensionKey: "nope"}); err != nil || len(h.server.Snapshots) != 0 {
			t.Fatalf("err %v", err)
		}
	})
	t.Run("a final refusal is not retried and not recorded", func(t *testing.T) {
		h := newHarness(t, models.InstanceTypeOnPrem)
		h.server.SnapshotOutcome = licenseserver.SnapshotNotPriced
		for range 2 {
			if err := h.reporter.HandleUsageEvent(ctx, job); err != nil {
				t.Fatal(err)
			}
		}
		if len(h.server.Snapshots) != 2 {
			t.Fatalf("nothing was recorded, so the value is sent again: %d", len(h.server.Snapshots))
		}
	})
	t.Run("a failure is returned for a retry and nothing is recorded", func(t *testing.T) {
		h := newHarness(t, models.InstanceTypeOnPrem)
		h.server.Err = licensetest.ErrUnavailable
		if err := h.reporter.HandleUsageEvent(ctx, job); err == nil {
			t.Fatal("want the failure")
		}
		h.server.Err = nil
		if err := h.reporter.HandleUsageEvent(ctx, job); err != nil || len(h.server.Snapshots) != 1 {
			t.Fatalf("the retry must send: %v %d", err, len(h.server.Snapshots))
		}
	})
	t.Run("self-hosted reports the whole instance as self-hosted", func(t *testing.T) {
		h := newHarness(t, models.InstanceTypeEnterpriseOnPrem)
		if err := h.reporter.HandleUsageEvent(ctx, job); err != nil {
			t.Fatal(err)
		}
		got := h.server.Snapshots[0]
		if _, scoped := h.orgs.Scopes[0].OrgID(); scoped || got.OrgID != "self-hosted" || got.Snapshot.Source != licenseserver.UsageSourceSelfHosted {
			t.Fatalf("got %+v", got)
		}
	})
}

func TestHandleMeteringEvents(t *testing.T) {
	ctx := context.Background()
	job := service.MeteringEventsJob{OrgID: "sub", Events: []service.MeteringEventRecord{
		{EventID: "e1", DimensionKey: "agent_vault_brokered_requests", Quantity: 2, OccurredAt: "2026-03-01T12:00:00.000Z"},
	}}
	h := newHarness(t, models.InstanceTypeCloud)
	if err := h.reporter.HandleMeteringEvents(ctx, job); err != nil {
		t.Fatal(err)
	}
	if got := h.server.Events[0]; got.OrgID != "root" || got.Events[0].EventID != "e1" || got.Source != licenseserver.UsageSourceCloud {
		t.Fatalf("an unpaid org's events still go out, at the root: %+v", got)
	}

	h.server.EventsOutcome = licenseserver.EventsOutcome{Rejected: true, Reason: "422 not priced"}
	if err := h.reporter.HandleMeteringEvents(ctx, job); err != nil {
		t.Fatalf("a rejection is final: %v", err)
	}
	h.server.Err = licensetest.ErrUnavailable
	if err := h.reporter.HandleMeteringEvents(ctx, job); err == nil {
		t.Fatal("want the failure so the queue retries")
	}
}

func TestFlushInstanceUsage(t *testing.T) {
	h := newHarness(t, models.InstanceTypeEnterpriseOnPrem)
	h.reporter.FlushInstanceUsage(context.Background())
	if len(h.jobs.UsageEvents) != 2 || h.jobs.UsageEvents[0].OrgID != "self-hosted" {
		t.Fatalf("got %+v", h.jobs.UsageEvents)
	}
	h.server.UsageDisabled = true
	h.reporter.FlushInstanceUsage(context.Background())
	if len(h.jobs.UsageEvents) != 2 {
		t.Fatal("nothing is queued when usage cannot be sent")
	}
}
