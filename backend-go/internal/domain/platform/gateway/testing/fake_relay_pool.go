package gatewaytest

import (
	"context"
	"slices"
	"sort"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/gateway/models"
	"github.com/infisical/api/internal/domain/platform/gateway/store"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type fakeRelays Fake

func sameOrg(a, b *string) bool {
	if a == nil || b == nil {
		return a == nil && b == nil
	}
	return *a == *b
}

func (f *fakeRelays) all(match func(models.RelayRecord) bool) []*models.Relay {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := []*models.Relay{}
	for _, rec := range f.relays {
		if match(rec) {
			out = append(out, models.RestoreRelay(rec))
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name() < out[j].Name() })
	return out
}

func (f *fakeRelays) first(match func(models.RelayRecord) bool) *models.Relay {
	if found := f.all(match); len(found) > 0 {
		return found[0]
	}
	return nil
}

func (f *fakeRelays) update(id string, change func(*models.RelayRecord)) *models.Relay {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.relays[id]
	if !ok {
		return nil
	}
	change(&rec)
	rec.UpdatedAt = time.Now()
	f.relays[id] = rec
	return models.RestoreRelay(rec)
}

func (f *fakeRelays) FindByID(_ context.Context, id string, _ pgtx.ReadFrom) (*models.Relay, error) {
	return f.first(func(r models.RelayRecord) bool { return r.ID == id }), nil
}

func (f *fakeRelays) FindInOrg(_ context.Context, id, orgID string) (*models.Relay, error) {
	return f.first(func(r models.RelayRecord) bool { return r.ID == id && sameOrg(r.OrgID, &orgID) }), nil
}

func (f *fakeRelays) FindByName(_ context.Context, name string, orgID *string) (*models.Relay, error) {
	return f.first(func(r models.RelayRecord) bool { return r.Name == name && sameOrg(r.OrgID, orgID) }), nil
}

func (f *fakeRelays) FindByIdentity(_ context.Context, identityID, orgID string) (*models.Relay, error) {
	return f.first(func(r models.RelayRecord) bool {
		return r.IdentityID != nil && *r.IdentityID == identityID && sameOrg(r.OrgID, &orgID)
	}), nil
}

func (f *fakeRelays) List(_ context.Context, orgID *string) ([]*models.Relay, error) {
	return f.all(func(r models.RelayRecord) bool { return sameOrg(r.OrgID, orgID) }), nil
}

func (f *fakeRelays) ListHeartbeatStale(_ context.Context) ([]*models.Relay, error) {
	now := time.Now()
	return f.all(func(r models.RelayRecord) bool { return models.RestoreRelay(r).IsHeartbeatStale(now) }), nil
}

func (f *fakeRelays) Insert(_ context.Context, relay *models.Relay) (*models.Relay, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec := relay.Record()
	for _, existing := range f.relays {
		// Postgres treats NULL org ids as distinct, so only org relays collide on name.
		if rec.OrgID != nil && sameOrg(existing.OrgID, rec.OrgID) && existing.Name == rec.Name {
			return nil, errutil.BadRequest("A relay named \"%s\" already exists", rec.Name)
		}
	}
	f.relays[rec.ID] = rec
	return models.RestoreRelay(rec), nil
}

func (f *fakeRelays) CountInOrgTree(_ context.Context, orgID string) (int, error) {
	return len(f.all(func(r models.RelayRecord) bool { return r.OrgID != nil && (*Fake)(f).sameTree(*r.OrgID, orgID) })), nil
}

func (f *fakeRelays) UpdateHost(_ context.Context, id, host string) (*models.Relay, error) {
	return f.update(id, func(r *models.RelayRecord) { r.Host = host }), nil
}

func (f *fakeRelays) RecordHeartbeat(_ context.Context, id string, at time.Time) error {
	f.update(id, func(r *models.RelayRecord) { r.Heartbeat = &at })
	return nil
}

func (f *fakeRelays) MarkHealthAlerted(_ context.Context, ids []string, at time.Time) error {
	for _, id := range ids {
		f.update(id, func(r *models.RelayRecord) { r.HealthAlertedAt = &at })
	}
	return nil
}

func (f *fakeRelays) BumpTokenVersion(_ context.Context, id string) (*int, error) {
	bumped := f.update(id, func(r *models.RelayRecord) {
		r.TokenVersion++
		r.Heartbeat = nil
	})
	if bumped == nil {
		return nil, nil //nolint:nilnil // absent row is not an error
	}
	version := bumped.TokenVersion()
	return &version, nil
}

func (f *fakeRelays) Delete(_ context.Context, id string) (*models.Relay, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.relays[id]
	if !ok {
		return nil, nil //nolint:nilnil // absent row is not an error
	}
	delete(f.relays, id)
	// gateways_v2.relayId is ON DELETE SET NULL.
	for gatewayID, gateway := range f.gateways {
		if gateway.RelayID != nil && *gateway.RelayID == id {
			gateway.RelayID = nil
			f.gateways[gatewayID] = gateway
		}
	}
	return models.RestoreRelay(rec), nil
}

type fakePools Fake

func poolNameTaken(name string) error {
	return errutil.BadRequest("A gateway pool named \"%s\" already exists in this organization.", name)
}

func (f *fakePools) nameTaken(orgID, name, exceptID string) bool {
	for _, rec := range f.pools {
		if rec.OrgID == orgID && rec.Name == name && rec.ID != exceptID {
			return true
		}
	}
	return false
}

func (f *fakePools) FindByID(_ context.Context, id string) (*models.Pool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if rec, ok := f.pools[id]; ok {
		return models.RestorePool(rec), nil
	}
	return nil, nil //nolint:nilnil // absent row is not an error
}

func (f *fakePools) FindInOrg(ctx context.Context, id, orgID string) (*models.Pool, error) {
	pool, _ := f.FindByID(ctx, id)
	if pool == nil || pool.OrgID() != orgID {
		return nil, nil //nolint:nilnil // absent row is not an error
	}
	return pool, nil
}

// members returns the pool's gateways ordered by name. The caller holds the lock.
func (f *fakePools) members(poolID string) []models.GatewayRecord {
	out := []models.GatewayRecord{}
	for _, m := range f.memberships {
		if gateway, ok := f.gateways[m.GatewayID]; ok && m.GatewayPoolID == poolID {
			out = append(out, gateway)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out
}

func (f *fakePools) ListByOrgWithDetails(_ context.Context, orgID string) ([]store.PoolDetails, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	now := time.Now()
	out := []store.PoolDetails{}
	for _, rec := range f.pools {
		if rec.OrgID != orgID {
			continue
		}
		details := store.PoolDetails{Pool: models.RestorePool(rec), MemberGatewayIDs: []string{}}
		for _, gateway := range f.members(rec.ID) {
			details.MemberCount++
			details.MemberGatewayIDs = append(details.MemberGatewayIDs, gateway.ID)
			if models.RestoreGateway(gateway).IsReachable(now) {
				details.HealthyMemberCount++
			}
		}
		sort.Strings(details.MemberGatewayIDs)
		out = append(out, details)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Pool.Name() < out[j].Pool.Name() })
	return out, nil
}

func (f *fakePools) ListMembers(_ context.Context, poolID string) ([]store.PoolMember, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := []store.PoolMember{}
	for _, g := range f.members(poolID) {
		out = append(out, store.PoolMember{
			ID: g.ID, Name: g.Name, RelayID: g.RelayID, Heartbeat: g.Heartbeat, HeartbeatTTL: g.HeartbeatTTL,
			DirectAddress: g.DirectAddress, DirectHeartbeat: g.DirectHeartbeat,
		})
	}
	return out, nil
}

func (f *fakePools) ListHealthyMembers(_ context.Context, poolID string) ([]*models.Gateway, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	now := time.Now()
	out := []*models.Gateway{}
	for _, rec := range f.members(poolID) {
		if gateway := models.RestoreGateway(rec); gateway.IsReachable(now) {
			out = append(out, gateway)
		}
	}
	return out, nil
}

func (f *fakePools) ListPoolIDsForGateway(_ context.Context, gatewayID string) ([]string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := []string{}
	for _, m := range f.memberships {
		if m.GatewayID == gatewayID {
			out = append(out, m.GatewayPoolID)
		}
	}
	return out, nil
}

func (f *fakePools) Insert(_ context.Context, pool *models.Pool) (*models.Pool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec := pool.Record()
	if f.nameTaken(rec.OrgID, rec.Name, "") {
		return nil, poolNameTaken(rec.Name)
	}
	f.pools[rec.ID] = rec
	return models.RestorePool(rec), nil
}

func (f *fakePools) CountInOrgTree(_ context.Context, orgID string) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	count := 0
	for _, rec := range f.pools {
		if (*Fake)(f).sameTree(rec.OrgID, orgID) {
			count++
		}
	}
	return count, nil
}

func (f *fakePools) Rename(_ context.Context, id, name string) (*models.Pool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.pools[id]
	if !ok {
		return nil, nil //nolint:nilnil // absent row is not an error
	}
	if f.nameTaken(rec.OrgID, name, id) {
		return nil, poolNameTaken(name)
	}
	rec.Name, rec.UpdatedAt = name, time.Now()
	f.pools[id] = rec
	return models.RestorePool(rec), nil
}

func (f *fakePools) Delete(_ context.Context, pool *models.Pool) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.inUse[pool.ID()] {
		return errutil.BadRequest("Cannot delete pool \"%s\" because it is referenced by one or more consumer configurations. Remove the pool reference from those configs first.", pool.Name())
	}
	delete(f.pools, pool.ID())
	f.memberships = slices.DeleteFunc(f.memberships, func(m models.PoolMembership) bool { return m.GatewayPoolID == pool.ID() })
	return nil
}

func (f *fakePools) AddMember(_ context.Context, poolID, gatewayID string) (*models.PoolMembership, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, m := range f.memberships {
		if m.GatewayPoolID == poolID && m.GatewayID == gatewayID {
			return nil, errutil.BadRequest("This gateway is already a member of the pool.")
		}
	}
	now := time.Now()
	membership := models.PoolMembership{ID: uuid.NewString(), GatewayPoolID: poolID, GatewayID: gatewayID, CreatedAt: now, UpdatedAt: now}
	f.memberships = append(f.memberships, membership)
	return &membership, nil
}

func (f *fakePools) RemoveMember(_ context.Context, poolID, gatewayID string) (*models.PoolMembership, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for i, m := range f.memberships {
		if m.GatewayPoolID == poolID && m.GatewayID == gatewayID {
			f.memberships = slices.Delete(f.memberships, i, i+1)
			return &m, nil
		}
	}
	return nil, nil //nolint:nilnil // absent row is not an error
}
