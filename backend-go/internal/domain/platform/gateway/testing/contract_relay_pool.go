package gatewaytest

import (
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/gateway/models"
	"github.com/infisical/api/internal/domain/platform/gateway/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func insertRelay(t *testing.T, s store.Relays, orgID *string, name string) *models.Relay {
	t.Helper()
	relay, err := models.NewRelay(models.NewRelayInput{OrgID: orgID, Name: name, Host: name + ".example.com"}, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	inserted, err := s.Insert(t.Context(), relay)
	if err != nil {
		t.Fatal(err)
	}
	return inserted
}

func reloadRelay(t *testing.T, s store.Relays, id string) models.RelayRecord {
	t.Helper()
	relay, err := s.FindByID(t.Context(), id, pgtx.Primary)
	if err != nil || relay == nil {
		t.Fatalf("reload relay %s: %+v %v", id, relay, err)
	}
	return relay.Record()
}

func hasRelay(relays []*models.Relay, id string) bool {
	return slices.ContainsFunc(relays, func(r *models.Relay) bool { return r.ID() == id })
}

// RunRelayStoreContract is the behaviour every store.Relays must have.
func RunRelayStoreContract(t *testing.T, s store.Relays, fx Fixtures) {
	t.Helper()
	ctx := t.Context()

	t.Run("insert then find, org and instance relays apart", func(t *testing.T) {
		org := fx.NewOrg(t)
		name := "relay-" + uuid.NewString()
		orgRelay := insertRelay(t, s, &org, name)
		instanceRelay := insertRelay(t, s, nil, name)
		if orgRelay.IsInstanceRelay() || !instanceRelay.IsInstanceRelay() || orgRelay.TokenVersion() != 0 {
			t.Fatalf("unexpected relays: %+v %+v", orgRelay.Record(), instanceRelay.Record())
		}

		if got, err := s.FindInOrg(ctx, orgRelay.ID(), org); err != nil || got == nil || got.ID() != orgRelay.ID() {
			t.Errorf("FindInOrg: %+v %v", got, err)
		}
		if got, err := s.FindInOrg(ctx, instanceRelay.ID(), org); got != nil || err != nil {
			t.Errorf("an instance relay is in no org: %+v %v", got, err)
		}
		if got, err := s.FindByName(ctx, name, &org); err != nil || got == nil || got.ID() != orgRelay.ID() {
			t.Errorf("FindByName in the org: %+v %v", got, err)
		}
		if got, err := s.FindByName(ctx, name, nil); err != nil || got == nil || got.ID() != instanceRelay.ID() {
			t.Errorf("FindByName among instance relays: %+v %v", got, err)
		}

		orgList, err := s.List(ctx, &org)
		if err != nil || len(orgList) != 1 || orgList[0].ID() != orgRelay.ID() {
			t.Errorf("List in the org: %+v %v", orgList, err)
		}
		instanceList, err := s.List(ctx, nil)
		if err != nil || !hasRelay(instanceList, instanceRelay.ID()) || hasRelay(instanceList, orgRelay.ID()) {
			t.Errorf("List of instance relays: %+v %v", instanceList, err)
		}
	})

	t.Run("missing and malformed ids are nil without error", func(t *testing.T) {
		for _, id := range []string{uuid.NewString(), "not-a-uuid"} {
			if got, err := s.FindByID(ctx, id, pgtx.Replica); got != nil || err != nil {
				t.Errorf("FindByID(%s): %+v %v", id, got, err)
			}
			if got, err := s.UpdateHost(ctx, id, "h"); got != nil || err != nil {
				t.Errorf("UpdateHost(%s): %+v %v", id, got, err)
			}
			if got, err := s.BumpTokenVersion(ctx, id); got != nil || err != nil {
				t.Errorf("BumpTokenVersion(%s): %v %v", id, got, err)
			}
			if got, err := s.Delete(ctx, id); got != nil || err != nil {
				t.Errorf("Delete(%s): %+v %v", id, got, err)
			}
		}
		if got, err := s.List(ctx, ptr("not-a-uuid")); err != nil || len(got) != 0 {
			t.Errorf("List in a malformed org: %+v %v", got, err)
		}
	})

	t.Run("a name is unique per org", func(t *testing.T) {
		org := fx.NewOrg(t)
		insertRelay(t, s, &org, "relay")
		duplicate, _ := models.NewRelay(models.NewRelayInput{OrgID: &org, Name: "relay", Host: "other.example.com"}, time.Now())
		_, err := s.Insert(ctx, duplicate)
		mustBadRequest(t, err, `A relay named "relay" already exists`)
		if list, _ := s.List(ctx, &org); len(list) != 1 {
			t.Fatalf("the refused insert must add nothing: %+v", list)
		}
	})

	t.Run("count over the org tree", func(t *testing.T) {
		root := fx.NewOrg(t)
		sub := fx.NewSubOrg(t, root)
		insertRelay(t, s, &root, "a")
		insertRelay(t, s, &sub, "b")
		for _, org := range []string{root, sub} {
			if count, err := s.CountInOrgTree(ctx, org); err != nil || count != 2 {
				t.Errorf("CountInOrgTree(%s) = %d %v, want 2", org, count, err)
			}
		}
	})

	t.Run("host, heartbeat, token version, delete", func(t *testing.T) {
		org := fx.NewOrg(t)
		relay := insertRelay(t, s, &org, "relay")
		updated, err := s.UpdateHost(ctx, relay.ID(), "new.example.com")
		if err != nil || updated == nil || updated.Host() != "new.example.com" {
			t.Fatalf("UpdateHost: %+v %v", updated, err)
		}
		if err := s.RecordHeartbeat(ctx, relay.ID(), time.Now()); err != nil {
			t.Fatal(err)
		}
		if reloadRelay(t, s, relay.ID()).Heartbeat == nil {
			t.Fatal("RecordHeartbeat must write the heartbeat")
		}
		version, err := s.BumpTokenVersion(ctx, relay.ID())
		if err != nil || version == nil || *version != 1 {
			t.Fatalf("BumpTokenVersion: %v %v", version, err)
		}
		if rec := reloadRelay(t, s, relay.ID()); rec.Heartbeat != nil || rec.TokenVersion != 1 {
			t.Fatalf("a bump clears the heartbeat: %+v", rec)
		}
		deleted, err := s.Delete(ctx, relay.ID())
		if err != nil || deleted == nil || deleted.ID() != relay.ID() {
			t.Fatalf("Delete: %+v %v", deleted, err)
		}
		if got, _ := s.FindByID(ctx, relay.ID(), pgtx.Primary); got != nil {
			t.Fatal("the relay must be gone")
		}
	})

	t.Run("stale heartbeats are listed until alerted", func(t *testing.T) {
		org := fx.NewOrg(t)
		stale, fresh, silent := insertRelay(t, s, &org, "stale"), insertRelay(t, s, &org, "fresh"), insertRelay(t, s, &org, "silent")
		if err := s.RecordHeartbeat(ctx, stale.ID(), time.Now().Add(-2*time.Hour)); err != nil {
			t.Fatal(err)
		}
		if err := s.RecordHeartbeat(ctx, fresh.ID(), time.Now()); err != nil {
			t.Fatal(err)
		}
		list, err := s.ListHeartbeatStale(ctx)
		if err != nil || !hasRelay(list, stale.ID()) || hasRelay(list, fresh.ID()) || hasRelay(list, silent.ID()) {
			t.Fatalf("ListHeartbeatStale: %+v %v", list, err)
		}
		if err := s.MarkHealthAlerted(ctx, []string{stale.ID(), "not-a-uuid"}, time.Now()); err != nil {
			t.Fatal(err)
		}
		if list, _ = s.ListHeartbeatStale(ctx); hasRelay(list, stale.ID()) {
			t.Fatal("an alerted relay is not listed again in the same outage")
		}
	})
}

// RunPoolStoreContract is the behaviour every store.Pools must have. It creates member gateways through gateways.
func RunPoolStoreContract(t *testing.T, s store.Pools, gateways store.Gateways, fx Fixtures) {
	t.Helper()
	ctx := t.Context()

	insertPool := func(t *testing.T, orgID, name string) *models.Pool {
		t.Helper()
		pool, err := models.NewPool(orgID, name, time.Now())
		if err != nil {
			t.Fatal(err)
		}
		inserted, err := s.Insert(ctx, pool)
		if err != nil {
			t.Fatal(err)
		}
		return inserted
	}

	t.Run("insert, find, rename", func(t *testing.T) {
		org := fx.NewOrg(t)
		pool := insertPool(t, org, "pool")
		if got, err := s.FindByID(ctx, pool.ID()); err != nil || got == nil || got.Name() != "pool" {
			t.Fatalf("FindByID: %+v %v", got, err)
		}
		if got, err := s.FindInOrg(ctx, pool.ID(), fx.NewOrg(t)); got != nil || err != nil {
			t.Fatalf("FindInOrg in another org: %+v %v", got, err)
		}
		other := insertPool(t, org, "other")
		duplicate, _ := models.NewPool(org, "pool", time.Now())
		_, err := s.Insert(ctx, duplicate)
		mustBadRequest(t, err, `A gateway pool named "pool" already exists in this organization.`)
		_, err = s.Rename(ctx, other.ID(), "pool")
		mustBadRequest(t, err, `A gateway pool named "pool" already exists in this organization.`)
		if got, _ := s.FindByID(ctx, other.ID()); got.Name() != "other" {
			t.Fatal("a refused rename must leave the name unchanged")
		}
		renamed, err := s.Rename(ctx, other.ID(), "renamed")
		if err != nil || renamed == nil || renamed.Name() != "renamed" {
			t.Fatalf("Rename: %+v %v", renamed, err)
		}
		for _, id := range []string{uuid.NewString(), "not-a-uuid"} {
			if got, err := s.FindByID(ctx, id); got != nil || err != nil {
				t.Errorf("FindByID(%s): %+v %v", id, got, err)
			}
			if got, err := s.Rename(ctx, id, "x"); got != nil || err != nil {
				t.Errorf("Rename(%s): %+v %v", id, got, err)
			}
		}
	})

	t.Run("count over the org tree", func(t *testing.T) {
		root := fx.NewOrg(t)
		sub := fx.NewSubOrg(t, root)
		insertPool(t, root, "a")
		insertPool(t, sub, "b")
		if count, err := s.CountInOrgTree(ctx, sub); err != nil || count != 2 {
			t.Fatalf("CountInOrgTree = %d %v, want 2", count, err)
		}
	})

	t.Run("members, healthy members and details", func(t *testing.T) {
		org := fx.NewOrg(t)
		pool, empty := insertPool(t, org, "b-pool"), insertPool(t, org, "a-empty")
		up, down := insertGateway(t, gateways, org, "up"), insertGateway(t, gateways, org, "down")
		connect(t, gateways, up, time.Minute)
		connect(t, gateways, down, time.Hour)
		for _, gateway := range []*models.Gateway{up, down} {
			membership, err := s.AddMember(ctx, pool.ID(), gateway.ID())
			if err != nil || membership.GatewayPoolID != pool.ID() || membership.GatewayID != gateway.ID() || membership.ID == "" {
				t.Fatalf("AddMember: %+v %v", membership, err)
			}
		}
		_, err := s.AddMember(ctx, pool.ID(), up.ID())
		mustBadRequest(t, err, "This gateway is already a member of the pool.")

		members, err := s.ListMembers(ctx, pool.ID())
		if err != nil || len(members) != 2 {
			t.Fatalf("ListMembers: %+v %v", members, err)
		}
		healthy, err := s.ListHealthyMembers(ctx, pool.ID())
		if err != nil || len(healthy) != 1 || healthy[0].ID() != up.ID() {
			t.Fatalf("ListHealthyMembers: %+v %v", healthy, err)
		}
		poolIDs, err := s.ListPoolIDsForGateway(ctx, up.ID())
		if err != nil || len(poolIDs) != 1 || poolIDs[0] != pool.ID() {
			t.Fatalf("ListPoolIDsForGateway: %v %v", poolIDs, err)
		}

		details, err := s.ListByOrgWithDetails(ctx, org)
		if err != nil || len(details) != 2 {
			t.Fatalf("ListByOrgWithDetails: %+v %v", details, err)
		}
		if details[0].Pool.ID() != empty.ID() || details[0].MemberCount != 0 || details[0].MemberGatewayIDs == nil || len(details[0].MemberGatewayIDs) != 0 {
			t.Fatalf("pools are ordered by name, and an empty pool has an empty member list: %+v", details[0])
		}
		if details[1].MemberCount != 2 || details[1].HealthyMemberCount != 1 || len(details[1].MemberGatewayIDs) != 2 {
			t.Fatalf("unexpected details: %+v", details[1])
		}

		removed, err := s.RemoveMember(ctx, pool.ID(), down.ID())
		if err != nil || removed == nil || removed.GatewayID != down.ID() {
			t.Fatalf("RemoveMember: %+v %v", removed, err)
		}
		if again, err := s.RemoveMember(ctx, pool.ID(), down.ID()); again != nil || err != nil {
			t.Fatalf("removing a non-member: %+v %v", again, err)
		}

		// Deleting a gateway takes it out of its pools.
		if _, err := gateways.Delete(ctx, up.ID()); err != nil {
			t.Fatal(err)
		}
		if members, _ = s.ListMembers(ctx, pool.ID()); len(members) != 0 {
			t.Fatalf("want no members left: %+v", members)
		}
	})

	t.Run("delete takes the memberships with it", func(t *testing.T) {
		org := fx.NewOrg(t)
		pool := insertPool(t, org, "pool")
		gateway := insertGateway(t, gateways, org, "gw")
		if _, err := s.AddMember(ctx, pool.ID(), gateway.ID()); err != nil {
			t.Fatal(err)
		}
		if err := s.Delete(ctx, pool); err != nil {
			t.Fatal(err)
		}
		if got, _ := s.FindByID(ctx, pool.ID()); got != nil {
			t.Fatal("the pool must be gone")
		}
		if poolIDs, _ := s.ListPoolIDsForGateway(ctx, gateway.ID()); len(poolIDs) != 0 {
			t.Fatalf("want no memberships left: %v", poolIDs)
		}
	})
}
