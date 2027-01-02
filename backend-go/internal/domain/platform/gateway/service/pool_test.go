package service

import (
	"context"
	"errors"
	"reflect"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/gateway/models"
	"github.com/infisical/api/internal/domain/platform/gateway/store"
	gatewaytest "github.com/infisical/api/internal/domain/platform/gateway/testing"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
)

type poolHarness struct {
	fake       *gatewaytest.Fake
	orgID      string
	otherOrgID string
	usage      *fakePoolUsage
	deps       *PoolDeps
	svc        *PoolService
	calls      []string
}

func newPoolHarness(t *testing.T) *poolHarness {
	t.Helper()
	fake := gatewaytest.NewFake()
	h := &poolHarness{fake: fake, orgID: fake.AddOrg("acme", ""), otherOrgID: fake.AddOrg("other", ""), usage: &fakePoolUsage{}}
	h.deps = &PoolDeps{
		Pools:      fake.Pools(),
		Gateways:   fake.Gateways(),
		Usage:      h.usage,
		Permission: fakePermission{calls: &h.calls},
		License:    fakeLicense{features: map[licensemodels.PlanFeature]bool{licensemodels.FeatureGatewayPool: true}, calls: &h.calls},
		Reviewers:  fakeReviewers{},
	}
	h.svc = NewPoolService(t.Context(), testLogger(), h.deps)
	return h
}

func (h *poolHarness) deny(action Action) {
	h.deps.Permission = fakePermission{denied: map[Action]bool{action: true}, calls: &h.calls}
}

func (h *poolHarness) withoutPlan() { h.deps.License = fakeLicense{calls: &h.calls} }

func (h *poolHarness) seedPool(t *testing.T, orgID, name string) *models.Pool {
	t.Helper()
	pool, err := models.NewPool(orgID, name, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := h.fake.Pools().Insert(t.Context(), pool); err != nil {
		t.Fatal(err)
	}
	return pool
}

func (h *poolHarness) seedGateway(t *testing.T, orgID, name string) *models.Gateway {
	t.Helper()
	gateway, err := models.NewGateway(models.NewGatewayInput{OrgID: orgID, Name: name}, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := h.fake.Gateways().Insert(t.Context(), gateway); err != nil {
		t.Fatal(err)
	}
	return gateway
}

// poolState is every pool of both orgs with its members, for asserting a refusal changed nothing.
func (h *poolHarness) poolState(t *testing.T) []store.PoolDetails {
	t.Helper()
	var state []store.PoolDetails
	for _, orgID := range []string{h.orgID, h.otherOrgID} {
		pools, err := h.fake.Pools().ListByOrgWithDetails(t.Context(), orgID)
		if err != nil {
			t.Fatal(err)
		}
		state = append(state, pools...)
	}
	return state
}

func (h *poolHarness) assertUnchanged(t *testing.T, before []store.PoolDetails) {
	t.Helper()
	if after := h.poolState(t); !reflect.DeepEqual(before, after) {
		t.Fatalf("state changed: before %+v, after %+v", before, after)
	}
}

const poolPlanMessage = "Your current plan does not support gateway pools. Please upgrade to an Enterprise plan."

func TestPoolCreate(t *testing.T) {
	t.Run("checks the permission, then the plan", func(t *testing.T) {
		h := newPoolHarness(t)
		h.withoutPlan()

		_, err := h.svc.Create(t.Context(), actorIn(h.orgID), "pool-a")

		assertRefused(t, err, 400, "BadRequest", poolPlanMessage)
		if want := []string{"permission:create-gateway-pools", "plan:gatewayPool"}; !reflect.DeepEqual(h.calls, want) {
			t.Fatalf("calls = %v, want %v", h.calls, want)
		}
		h.assertUnchanged(t, nil)
	})

	t.Run("refuses without CreateGatewayPools", func(t *testing.T) {
		h := newPoolHarness(t)
		h.deny(ActionCreateGatewayPools)

		_, err := h.svc.Create(t.Context(), actorIn(h.orgID), "pool-a")

		assertRefused(t, err, 403, "PermissionDenied", "You are not allowed to create-gateway-pools on gateway-pool")
		h.assertUnchanged(t, nil)
	})

	t.Run("creates a pool in the actor's org", func(t *testing.T) {
		h := newPoolHarness(t)

		pool, err := h.svc.Create(t.Context(), actorIn(h.orgID), "pool-a")
		if err != nil {
			t.Fatal(err)
		}

		if pool.OrgID() != h.orgID || pool.Name() != "pool-a" {
			t.Fatalf("pool = %+v", pool.Record())
		}
		stored, _ := h.fake.Pools().FindInOrg(t.Context(), pool.ID(), h.orgID)
		if stored == nil {
			t.Fatal("pool was not stored")
		}
	})

	t.Run("refuses a duplicate name with the legacy message", func(t *testing.T) {
		h := newPoolHarness(t)
		h.seedPool(t, h.orgID, "pool-a")
		before := h.poolState(t)

		_, err := h.svc.Create(t.Context(), actorIn(h.orgID), "pool-a")

		assertRefused(t, err, 400, "BadRequest", `A gateway pool named "pool-a" already exists in this organization.`)
		h.assertUnchanged(t, before)
	})
}

func TestPoolCreate_ResourceLimit(t *testing.T) {
	capped := func(h *poolHarness, limit int) {
		h.deps.License = fakeLicense{
			features: map[licensemodels.PlanFeature]bool{licensemodels.FeatureGatewayPool: true},
			limits:   map[string]any{string(licensemodels.LimitPlatformGatewayPoolsPerOrg): limit},
		}
	}

	t.Run("refuses a pool past the plan's cap, counting the sub-orgs too", func(t *testing.T) {
		h := newPoolHarness(t)
		subOrgID := h.fake.AddOrg("sub", h.orgID)
		h.seedPool(t, h.orgID, "pool-a")
		h.seedPool(t, subOrgID, "pool-b")
		capped(h, 2)
		before := h.poolState(t)

		_, err := h.svc.Create(t.Context(), actorIn(h.orgID), "pool-c")

		assertRefused(t, err, 400, "ResourceLimitExceeded",
			"Your organization and its sub-organizations already have the maximum of 2 gateway pools. Delete gateway pools you no longer use before creating another.")
		h.assertUnchanged(t, before)
	})

	t.Run("allows pools up to the plan's cap", func(t *testing.T) {
		h := newPoolHarness(t)
		h.seedPool(t, h.orgID, "pool-a")
		capped(h, 2)

		if _, err := h.svc.Create(t.Context(), actorIn(h.orgID), "pool-b"); err != nil {
			t.Fatal(err)
		}
	})

	t.Run("does not count pools when the plan has no cap", func(t *testing.T) {
		h := newPoolHarness(t)
		h.deps.Pools = countRefusingPools{h.fake.Pools()}

		if _, err := h.svc.Create(t.Context(), actorIn(h.orgID), "pool-a"); err != nil {
			t.Fatal(err)
		}
	})
}

// countRefusingPools fails the test path that counts pools when it must not.
type countRefusingPools struct{ store.Pools }

func (countRefusingPools) CountInOrgTree(context.Context, string) (int, error) {
	return 0, errors.New("pools were counted")
}

func TestPoolList(t *testing.T) {
	t.Run("adds connected resource counts with one batched call", func(t *testing.T) {
		h := newPoolHarness(t)
		a := h.seedPool(t, h.orgID, "pool-a")
		b := h.seedPool(t, h.orgID, "pool-b")
		h.usage.counts = map[string]int{a.ID(): 3}

		items, err := h.svc.List(t.Context(), actorIn(h.orgID))
		if err != nil {
			t.Fatal(err)
		}

		if len(items) != 2 || items[0].ConnectedResourcesCount != 3 || items[1].ConnectedResourcesCount != 0 {
			t.Fatalf("items = %+v", items)
		}
		if want := [][]string{{a.ID(), b.ID()}}; !reflect.DeepEqual(h.usage.countCalls, want) {
			t.Fatalf("count calls = %v, want %v", h.usage.countCalls, want)
		}
	})

	t.Run("does not read usage when the org has no pools", func(t *testing.T) {
		h := newPoolHarness(t)

		items, err := h.svc.List(t.Context(), actorIn(h.orgID))
		if err != nil {
			t.Fatal(err)
		}

		if items == nil || len(items) != 0 || len(h.usage.countCalls) != 0 {
			t.Fatalf("items = %v, count calls = %v", items, h.usage.countCalls)
		}
	})
}

func TestPoolGet(t *testing.T) {
	t.Run("returns the pool with its members", func(t *testing.T) {
		h := newPoolHarness(t)
		pool := h.seedPool(t, h.orgID, "pool-a")
		gateway := h.seedGateway(t, h.orgID, "gw-1")
		if _, err := h.fake.Pools().AddMember(t.Context(), pool.ID(), gateway.ID()); err != nil {
			t.Fatal(err)
		}

		got, err := h.svc.Get(t.Context(), actorIn(h.orgID), pool.ID())
		if err != nil {
			t.Fatal(err)
		}

		if got.Pool.ID() != pool.ID() || len(got.Gateways) != 1 || got.Gateways[0].ID != gateway.ID() || got.Gateways[0].Name != "gw-1" {
			t.Fatalf("got %+v", got)
		}
	})

	t.Run("404s a pool of another org", func(t *testing.T) {
		h := newPoolHarness(t)
		pool := h.seedPool(t, h.otherOrgID, "pool-a")

		_, err := h.svc.Get(t.Context(), actorIn(h.orgID), pool.ID())

		assertRefused(t, err, 404, "NotFound", "Gateway pool with ID "+pool.ID()+" not found")
	})
}

func TestPoolRename(t *testing.T) {
	t.Run("renames the pool after the permission and plan checks", func(t *testing.T) {
		h := newPoolHarness(t)
		pool := h.seedPool(t, h.orgID, "pool-a")
		name := "pool-b"

		renamed, err := h.svc.Rename(t.Context(), actorIn(h.orgID), pool.ID(), &name)
		if err != nil {
			t.Fatal(err)
		}

		if renamed.Name() != "pool-b" {
			t.Fatalf("name = %q", renamed.Name())
		}
		if want := []string{"permission:edit-gateway-pools", "plan:gatewayPool"}; !reflect.DeepEqual(h.calls, want) {
			t.Fatalf("calls = %v, want %v", h.calls, want)
		}
	})

	t.Run("returns the pool unchanged when no name is given", func(t *testing.T) {
		h := newPoolHarness(t)
		pool := h.seedPool(t, h.orgID, "pool-a")
		before := h.poolState(t)

		got, err := h.svc.Rename(t.Context(), actorIn(h.orgID), pool.ID(), nil)
		if err != nil {
			t.Fatal(err)
		}

		if got.Name() != "pool-a" {
			t.Fatalf("name = %q", got.Name())
		}
		h.assertUnchanged(t, before)
	})

	t.Run("refuses without the plan", func(t *testing.T) {
		h := newPoolHarness(t)
		pool := h.seedPool(t, h.orgID, "pool-a")
		h.withoutPlan()
		before := h.poolState(t)
		name := "pool-b"

		_, err := h.svc.Rename(t.Context(), actorIn(h.orgID), pool.ID(), &name)

		assertRefused(t, err, 400, "BadRequest", poolPlanMessage)
		h.assertUnchanged(t, before)
	})

	t.Run("404s a pool of another org", func(t *testing.T) {
		h := newPoolHarness(t)
		pool := h.seedPool(t, h.otherOrgID, "pool-a")
		before := h.poolState(t)
		name := "pool-b"

		_, err := h.svc.Rename(t.Context(), actorIn(h.orgID), pool.ID(), &name)

		assertRefused(t, err, 404, "NotFound", "Gateway pool with ID "+pool.ID()+" not found")
		h.assertUnchanged(t, before)
	})
}

func TestPoolDelete(t *testing.T) {
	t.Run("deletes without a plan check and returns the pool as it was", func(t *testing.T) {
		h := newPoolHarness(t)
		pool := h.seedPool(t, h.orgID, "pool-a")
		h.withoutPlan()

		deleted, err := h.svc.Delete(t.Context(), actorIn(h.orgID), pool.ID())
		if err != nil {
			t.Fatal(err)
		}

		if deleted.ID() != pool.ID() || deleted.Name() != "pool-a" {
			t.Fatalf("deleted = %+v", deleted.Record())
		}
		h.assertUnchanged(t, nil)
	})

	t.Run("refuses without DeleteGatewayPools", func(t *testing.T) {
		h := newPoolHarness(t)
		pool := h.seedPool(t, h.orgID, "pool-a")
		h.deny(ActionDeleteGatewayPools)
		before := h.poolState(t)

		_, err := h.svc.Delete(t.Context(), actorIn(h.orgID), pool.ID())

		assertRefused(t, err, 403, "PermissionDenied", "You are not allowed to delete-gateway-pools on gateway-pool")
		h.assertUnchanged(t, before)
	})

	t.Run("refuses while gateways review Kubernetes tokens through the pool", func(t *testing.T) {
		h := newPoolHarness(t)
		pool := h.seedPool(t, h.orgID, "pool-a")
		gateway := h.seedGateway(t, h.orgID, "gw-1")
		unknownGatewayID := uuid.NewString()
		h.deps.Reviewers = fakeReviewers{throughPool: []KubernetesReviewer{
			{IsGateway: true, ID: gateway.ID()},
			{IsGateway: true, ID: unknownGatewayID},
			{ID: "kmip-1", Label: "KMIP server"},
		}}
		before := h.poolState(t)

		_, err := h.svc.Delete(t.Context(), actorIn(h.orgID), pool.ID())

		assertRefused(t, err, 400, "BadRequest",
			"Gateway pool 'pool-a' reviews Kubernetes tokens for 'gw-1', '"+unknownGatewayID+"', KMIP server 'kmip-1'. Point them at a different reviewer before deleting this pool.")
		h.assertUnchanged(t, before)
	})

	t.Run("refuses while projects run infrastructure on the pool", func(t *testing.T) {
		h := newPoolHarness(t)
		pool := h.seedPool(t, h.orgID, "pool-a")
		h.usage.iacProjects = []models.ConnectedIacProject{{ID: "p1", Name: "infra"}, {ID: "p2", Name: "network"}}
		before := h.poolState(t)

		_, err := h.svc.Delete(t.Context(), actorIn(h.orgID), pool.ID())

		assertRefused(t, err, 400, "BadRequest",
			"Gateway pool 'pool-a' runs infrastructure for project(s) 'infra', 'network'. Choose a different gateway or pool in those projects' Infrastructure Management settings before deleting this pool.")
		h.assertUnchanged(t, before)
	})

	t.Run("maps a consumer's foreign key to the legacy message", func(t *testing.T) {
		h := newPoolHarness(t)
		pool := h.seedPool(t, h.orgID, "pool-a")
		h.fake.MarkInUse(pool.ID())
		before := h.poolState(t)

		_, err := h.svc.Delete(t.Context(), actorIn(h.orgID), pool.ID())

		assertRefused(t, err, 400, "BadRequest", `Cannot delete pool "pool-a" because it is referenced by one or more consumer configurations. Remove the pool reference from those configs first.`)
		h.assertUnchanged(t, before)
	})

	t.Run("404s a pool of another org", func(t *testing.T) {
		h := newPoolHarness(t)
		pool := h.seedPool(t, h.otherOrgID, "pool-a")
		before := h.poolState(t)

		_, err := h.svc.Delete(t.Context(), actorIn(h.orgID), pool.ID())

		assertRefused(t, err, 404, "NotFound", "Gateway pool with ID "+pool.ID()+" not found")
		h.assertUnchanged(t, before)
	})
}

func TestPoolAddGateway(t *testing.T) {
	t.Run("adds the gateway and names both", func(t *testing.T) {
		h := newPoolHarness(t)
		pool := h.seedPool(t, h.orgID, "pool-a")
		gateway := h.seedGateway(t, h.orgID, "gw-1")

		change, err := h.svc.AddGateway(t.Context(), actorIn(h.orgID), pool.ID(), gateway.ID())
		if err != nil {
			t.Fatal(err)
		}

		if change.PoolName != "pool-a" || change.GatewayName != "gw-1" ||
			change.Membership.GatewayPoolID != pool.ID() || change.Membership.GatewayID != gateway.ID() {
			t.Fatalf("change = %+v", change)
		}
		members, _ := h.fake.Pools().ListMembers(t.Context(), pool.ID())
		if len(members) != 1 {
			t.Fatalf("members = %+v", members)
		}
	})

	t.Run("refuses without the plan", func(t *testing.T) {
		h := newPoolHarness(t)
		pool := h.seedPool(t, h.orgID, "pool-a")
		gateway := h.seedGateway(t, h.orgID, "gw-1")
		h.withoutPlan()
		before := h.poolState(t)

		_, err := h.svc.AddGateway(t.Context(), actorIn(h.orgID), pool.ID(), gateway.ID())

		assertRefused(t, err, 400, "BadRequest", poolPlanMessage)
		h.assertUnchanged(t, before)
	})

	t.Run("404s a gateway of another org", func(t *testing.T) {
		h := newPoolHarness(t)
		pool := h.seedPool(t, h.orgID, "pool-a")
		gateway := h.seedGateway(t, h.otherOrgID, "gw-1")
		before := h.poolState(t)

		_, err := h.svc.AddGateway(t.Context(), actorIn(h.orgID), pool.ID(), gateway.ID())

		assertRefused(t, err, 404, "NotFound", "Gateway with ID "+gateway.ID()+" not found")
		h.assertUnchanged(t, before)
	})

	t.Run("refuses a gateway that is already a member", func(t *testing.T) {
		h := newPoolHarness(t)
		pool := h.seedPool(t, h.orgID, "pool-a")
		gateway := h.seedGateway(t, h.orgID, "gw-1")
		if _, err := h.svc.AddGateway(t.Context(), actorIn(h.orgID), pool.ID(), gateway.ID()); err != nil {
			t.Fatal(err)
		}
		before := h.poolState(t)

		_, err := h.svc.AddGateway(t.Context(), actorIn(h.orgID), pool.ID(), gateway.ID())

		assertRefused(t, err, 400, "BadRequest", "This gateway is already a member of the pool.")
		h.assertUnchanged(t, before)
	})
}

func TestPoolRemoveGateway(t *testing.T) {
	t.Run("removes a member without a plan check", func(t *testing.T) {
		h := newPoolHarness(t)
		pool := h.seedPool(t, h.orgID, "pool-a")
		gateway := h.seedGateway(t, h.orgID, "gw-1")
		if _, err := h.fake.Pools().AddMember(t.Context(), pool.ID(), gateway.ID()); err != nil {
			t.Fatal(err)
		}
		h.withoutPlan()

		change, err := h.svc.RemoveGateway(t.Context(), actorIn(h.orgID), pool.ID(), gateway.ID())
		if err != nil {
			t.Fatal(err)
		}

		if change.PoolName != "pool-a" || change.GatewayName != "gw-1" {
			t.Fatalf("change = %+v", change)
		}
		members, _ := h.fake.Pools().ListMembers(t.Context(), pool.ID())
		if len(members) != 0 {
			t.Fatalf("members = %+v", members)
		}
	})

	t.Run("404s a gateway that is not a member", func(t *testing.T) {
		h := newPoolHarness(t)
		pool := h.seedPool(t, h.orgID, "pool-a")
		gateway := h.seedGateway(t, h.orgID, "gw-1")
		before := h.poolState(t)

		_, err := h.svc.RemoveGateway(t.Context(), actorIn(h.orgID), pool.ID(), gateway.ID())

		assertRefused(t, err, 404, "NotFound", "Gateway is not a member of this pool.")
		h.assertUnchanged(t, before)
	})
}

func TestPoolConnectedResources(t *testing.T) {
	t.Run("returns the pool kinds from the usage reader", func(t *testing.T) {
		h := newPoolHarness(t)
		pool := h.seedPool(t, h.orgID, "pool-a")
		h.usage.resources = &models.PoolConnectedResources{IacProjects: []models.ConnectedIacProject{{ID: "p1", Name: "infra"}}}

		got, err := h.svc.ConnectedResources(t.Context(), actorIn(h.orgID), pool.ID())
		if err != nil {
			t.Fatal(err)
		}

		if got != h.usage.resources {
			t.Fatalf("got %+v", got)
		}
	})

	t.Run("404s a pool of another org", func(t *testing.T) {
		h := newPoolHarness(t)
		pool := h.seedPool(t, h.otherOrgID, "pool-a")

		_, err := h.svc.ConnectedResources(t.Context(), actorIn(h.orgID), pool.ID())

		assertRefused(t, err, 404, "NotFound", "Gateway pool with ID "+pool.ID()+" not found")
	})
}
