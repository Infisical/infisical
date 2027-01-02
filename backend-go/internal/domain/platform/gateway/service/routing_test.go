package service

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/infisical/api/internal/domain/platform/gateway/models"
	"github.com/infisical/api/internal/domain/platform/gateway/store"
	"github.com/infisical/api/internal/domain/platform/gateway/tunnel"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/keystore"
)

type routingHarness struct {
	*poolHarness
	keys    *keystore.MemoryKeyStore
	load    *tunnel.LoadCache
	routing *RoutingService
	pool    *models.Pool
}

func newRoutingHarness(t *testing.T) *routingHarness {
	t.Helper()
	h := &routingHarness{poolHarness: newPoolHarness(t), keys: keystore.NewMemoryKeyStore()}
	h.load = tunnel.NewLoadCache(testLogger(), h.keys)
	t.Cleanup(h.load.Stop)
	h.routing = NewRoutingService(t.Context(), testLogger(), &RoutingDeps{Pools: h.fake.Pools(), Load: h.load})
	h.pool = h.seedPool(t, h.orgID, "pool-1")
	return h
}

// member adds a gateway to the pool, reachable over its direct transport when healthy.
func (h *routingHarness) member(t *testing.T, name string, healthy bool) *models.Gateway {
	t.Helper()
	gateway := h.seedGateway(t, h.orgID, name)
	address := "10.0.0.1:8443"
	if _, err := h.fake.Gateways().WriteTransports(t.Context(), gateway.ID(), gateway.TokenVersion(), store.TransportWrite{DirectAddress: &address}); err != nil {
		t.Fatal(err)
	}
	if healthy {
		if err := h.fake.Gateways().RecordProbe(t.Context(), gateway.ID(), store.Probe{Transport: models.TransportDirect, At: time.Now(), HeartbeatTTL: 60}); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := h.fake.Pools().AddMember(t.Context(), h.pool.ID(), gateway.ID()); err != nil {
		t.Fatal(err)
	}
	return gateway
}

func TestSelectGatewayFromPool(t *testing.T) {
	h := newRoutingHarness(t)
	_, err := h.routing.SelectGatewayFromPool(t.Context(), SelectFromPool{PoolID: "00000000-0000-0000-0000-000000000000"})
	wantError(t, err, "NotFound", "Gateway pool with ID '00000000-0000-0000-0000-000000000000' not found")

	h.member(t, "down", false)
	_, err = h.routing.SelectGatewayFromPool(t.Context(), SelectFromPool{PoolID: h.pool.ID()})
	wantError(t, err, "BadRequest", "Gateway pool has no healthy gateways.")
	_, err = h.routing.SelectGatewayFromPool(t.Context(), SelectFromPool{PoolID: h.pool.ID(), UnavailableMessage: "custom"})
	wantError(t, err, "BadRequest", "custom")

	busy, idle := h.member(t, "busy", true), h.member(t, "idle", true)
	if err := h.load.RecordReportedLoad(t.Context(), busy.ID(), 10); err != nil {
		t.Fatal(err)
	}
	if err := h.load.RecordReportedLoad(t.Context(), idle.ID(), 1); err != nil {
		t.Fatal(err)
	}
	selected, err := h.routing.SelectGatewayFromPool(t.Context(), SelectFromPool{PoolID: h.pool.ID()})
	if err != nil {
		t.Fatal(err)
	}
	if selected.ID() != idle.ID() {
		t.Fatalf("selected %s, want the least loaded member", selected.Name())
	}

	h.load.MarkSuspect(t.Context(), idle.ID())
	selected, err = h.routing.SelectGatewayFromPool(t.Context(), SelectFromPool{PoolID: h.pool.ID()})
	if err != nil {
		t.Fatal(err)
	}
	if selected.ID() != busy.ID() {
		t.Fatalf("selected %s, want the member that is not suspect", selected.Name())
	}

	selected, err = h.routing.SelectGatewayFromPool(t.Context(), SelectFromPool{
		PoolID: h.pool.ID(), Exclude: map[string]bool{busy.ID(): true},
	})
	if err != nil {
		t.Fatal(err)
	}
	if selected.ID() != idle.ID() {
		t.Fatalf("selected %s, want the only one left after exclusion (even though suspect)", selected.Name())
	}
}

func TestRunWithPoolFailover(t *testing.T) {
	h := newRoutingHarness(t)
	_, err := h.routing.RunWithPoolFailover(t.Context(), PoolFailover{}, func(context.Context, string) error { return nil })
	wantError(t, err, "BadRequest", "No gateway or gateway pool is configured.")

	direct, err := h.routing.RunWithPoolFailover(t.Context(), PoolFailover{GatewayID: "gw", PoolID: h.pool.ID()}, func(context.Context, string) error { return nil })
	if err != nil || direct != "gw" {
		t.Fatalf("bound gateway = %q %v", direct, err)
	}

	h.member(t, "a", true)
	h.member(t, "b", true)
	var tried []string
	refused := errutil.BadRequest("connect ECONNREFUSED")
	used, err := h.routing.RunWithPoolFailover(t.Context(), PoolFailover{PoolID: h.pool.ID()}, func(ctx context.Context, gatewayID string) error {
		tried = append(tried, gatewayID)
		if len(tried) == 1 {
			tunnel.MarkTransportFailureForTest(ctx)
			return refused
		}
		return nil
	})
	if err != nil || len(tried) != 2 || tried[0] == tried[1] || used != tried[1] {
		t.Fatalf("failover = %q %v after %v", used, err, tried)
	}

	tried = nil
	targetErr := errors.New("target said no")
	_, err = h.routing.RunWithPoolFailover(t.Context(), PoolFailover{PoolID: h.pool.ID()}, func(ctx context.Context, gatewayID string) error {
		tried = append(tried, gatewayID)
		return targetErr
	})
	if !errors.Is(err, targetErr) || len(tried) != 1 {
		t.Fatalf("a target error must not be retried: %v after %v", err, tried)
	}

	tried = nil
	_, err = h.routing.RunWithPoolFailover(t.Context(), PoolFailover{PoolID: h.pool.ID(), MaxAttempts: 5}, func(ctx context.Context, gatewayID string) error {
		tried = append(tried, gatewayID)
		tunnel.MarkTransportFailureForTest(ctx)
		return refused
	})
	if !errors.Is(err, refused) || len(tried) != 2 {
		t.Fatalf("out of members: %v after %v, want the transport error after both members", err, tried)
	}
}

type fixedSettings bool

func (s fixedSettings) RequireGatewayPools(context.Context, string) (bool, error) {
	return bool(s), nil
}

func TestAttachService(t *testing.T) {
	h := newPoolHarness(t)
	pool := h.seedPool(t, h.orgID, "pool-1")
	otherPool := h.seedPool(t, h.otherOrgID, "pool-2")
	gateway := h.seedGateway(t, h.orgID, "gw-1")
	deps := &AttachDeps{Gateways: h.fake.Gateways(), Pools: h.fake.Pools(), Permission: h.deps.Permission, License: h.deps.License, Settings: fixedSettings(true)}
	attach := NewAttachService(t.Context(), testLogger(), deps)
	actor := actorIn(h.orgID)
	ctx := t.Context()

	if err := attach.ResolveAttachableGatewayFromPool(ctx, actor, pool.ID(), h.orgID); err != nil {
		t.Fatal(err)
	}
	wantError(t, attach.ResolveAttachableGatewayFromPool(ctx, actor, otherPool.ID(), h.orgID), "NotFound", "Gateway pool with ID "+otherPool.ID()+" not found")
	deps.Permission = fakePermission{denied: map[Action]bool{ActionAttachGatewayPools: true}}
	wantError(t, attach.ResolveAttachableGatewayFromPool(ctx, actor, pool.ID(), h.orgID), "PermissionDenied", "")
	deps.License = fakeLicense{}
	wantError(t, attach.ResolveAttachableGatewayFromPool(ctx, actor, pool.ID(), h.orgID), "BadRequest",
		"Your current plan does not support gateway pools. Please upgrade to an Enterprise plan.")

	if err := attach.AssertGatewayBindingInOrg(ctx, gateway.ID(), pool.ID(), h.orgID); err != nil {
		t.Fatal(err)
	}
	wantError(t, attach.AssertGatewayBindingInOrg(ctx, gateway.ID(), "", h.otherOrgID), "NotFound", "Gateway with ID '"+gateway.ID()+"' not found")
	wantError(t, attach.AssertGatewayBindingInOrg(ctx, "", otherPool.ID(), h.orgID), "NotFound", "Gateway pool with ID '"+otherPool.ID()+"' not found")

	if err := attach.AssertIndividualGatewayAllowed(ctx, h.orgID, gateway.ID(), gateway.ID(), ""); err != nil {
		t.Fatalf("an unchanged gateway must stay allowed: %v", err)
	}
	err := attach.AssertIndividualGatewayAllowed(ctx, h.orgID, gateway.ID(), "", "Template \"t\"")
	if err == nil || !errorsMessageHasPrefix(err, "Template \"t\" uses an individual gateway") {
		t.Fatalf("err = %v", err)
	}
	deps.Settings = fixedSettings(false)
	if err := attach.AssertIndividualGatewayAllowed(ctx, h.orgID, gateway.ID(), "", ""); err != nil {
		t.Fatal(err)
	}

	deps.Settings = fixedSettings(true)
	deps.Permission = fakePermission{}
	if err := attach.AssertKubernetesProxyAttachable(ctx, actor, KubernetesProxy{GatewayID: gateway.ID(), TokenReviewMode: "gateway"}, ""); err != nil {
		t.Fatalf("gateway review mode is exempt from the pool requirement: %v", err)
	}
	wantError(t, attach.AssertKubernetesProxyAttachable(ctx, actor, KubernetesProxy{GatewayID: gateway.ID(), TokenReviewMode: "api"}, ""), "BadRequest", "")
	deps.Permission = fakePermission{denied: map[Action]bool{ActionAttachGatewayPools: true}}
	wantError(t, attach.AssertKubernetesProxyAttachable(ctx, actor, KubernetesProxy{GatewayPoolID: pool.ID()}, ""), "PermissionDenied", "")
}

func errorsMessageHasPrefix(err error, prefix string) bool {
	var appErr *errutil.Error
	return errors.As(err, &appErr) && len(appErr.Message) >= len(prefix) && appErr.Message[:len(prefix)] == prefix
}
