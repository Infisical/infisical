// Package gatewaytest holds the in-memory gateway stores and the contracts every store must pass.
package gatewaytest

import (
	"context"
	"slices"
	"sort"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/gateway/models"
	"github.com/infisical/api/internal/domain/platform/gateway/store"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type fakeOrg struct {
	name      string
	rootOrgID string
}

// Fake is the in-memory state behind the gateway, relay and pool stores. They share it because
// pools read gateways and a deleted gateway leaves its pools, as the foreign keys do in Postgres.
type Fake struct {
	mu          sync.Mutex
	orgs        map[string]fakeOrg
	identities  map[string]string
	gateways    map[string]models.GatewayRecord
	relays      map[string]models.RelayRecord
	pools       map[string]models.PoolRecord
	memberships []models.PoolMembership
	inUse       map[string]bool
}

// NewFake returns empty stores.
func NewFake() *Fake {
	return &Fake{
		orgs: map[string]fakeOrg{}, identities: map[string]string{}, gateways: map[string]models.GatewayRecord{},
		relays: map[string]models.RelayRecord{}, pools: map[string]models.PoolRecord{}, inUse: map[string]bool{},
	}
}

// AddOrg adds an org and returns its id. rootOrgID is empty for a root org.
func (f *Fake) AddOrg(name, rootOrgID string) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	id := uuid.NewString()
	f.orgs[id] = fakeOrg{name: name, rootOrgID: rootOrgID}
	return id
}

// AddIdentity adds a machine identity and returns its id.
func (f *Fake) AddIdentity(name string) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	id := uuid.NewString()
	f.identities[id] = name
	return id
}

// MarkInUse makes deleting the gateway or pool fail the way a foreign key from a consumer's table does.
func (f *Fake) MarkInUse(id string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.inUse[id] = true
}

// Snapshot captures the state and returns a function that puts it back, for pgtx.NewInMemoryRunner.
func (f *Fake) Snapshot() func() {
	f.mu.Lock()
	defer f.mu.Unlock()
	gateways, relays, pools := cloneMap(f.gateways), cloneMap(f.relays), cloneMap(f.pools)
	memberships := slices.Clone(f.memberships)
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.gateways, f.relays, f.pools, f.memberships = gateways, relays, pools, memberships
	}
}

func cloneMap[V any](m map[string]V) map[string]V {
	out := make(map[string]V, len(m))
	for k, v := range m {
		out[k] = v
	}
	return out
}

// Gateways returns the store.Gateways view.
func (f *Fake) Gateways() store.Gateways { return (*fakeGateways)(f) }

// Relays returns the store.Relays view.
func (f *Fake) Relays() store.Relays { return (*fakeRelays)(f) }

// Pools returns the store.Pools view.
func (f *Fake) Pools() store.Pools { return (*fakePools)(f) }

func (f *Fake) rootOf(orgID string) string {
	if org, ok := f.orgs[orgID]; ok && org.rootOrgID != "" {
		return org.rootOrgID
	}
	return orgID
}

func (f *Fake) sameTree(a, b string) bool { return f.rootOf(a) == f.rootOf(b) }

type fakeGateways Fake

func (f *fakeGateways) first(match func(models.GatewayRecord) bool) *models.Gateway {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, rec := range f.gateways {
		if match(rec) {
			return models.RestoreGateway(rec)
		}
	}
	return nil
}

func (f *fakeGateways) all(match func(models.GatewayRecord) bool) []*models.Gateway {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := []*models.Gateway{}
	for _, rec := range f.gateways {
		if match(rec) {
			out = append(out, models.RestoreGateway(rec))
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name() < out[j].Name() })
	return out
}

// update applies change to the stored gateway and reports whether it exists.
func (f *fakeGateways) update(id string, change func(*models.GatewayRecord)) (*models.Gateway, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.gateways[id]
	if !ok {
		return nil, false
	}
	change(&rec)
	rec.UpdatedAt = time.Now()
	f.gateways[id] = rec
	return models.RestoreGateway(rec), true
}

func (f *fakeGateways) nameTaken(orgID, name, exceptID string) bool {
	for _, rec := range f.gateways {
		if rec.OrgID == orgID && rec.Name == name && rec.ID != exceptID {
			return true
		}
	}
	return false
}

func (f *fakeGateways) FindByID(_ context.Context, id string, _ pgtx.ReadFrom) (*models.Gateway, error) {
	return f.first(func(g models.GatewayRecord) bool { return g.ID == id }), nil
}

func (f *fakeGateways) FindWithOrgName(ctx context.Context, id string, from pgtx.ReadFrom) (*store.GatewayWithOrgName, error) {
	gateway, _ := f.FindByID(ctx, id, from)
	if gateway == nil {
		return nil, nil //nolint:nilnil // absent row is not an error
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	org, ok := f.orgs[gateway.OrgID()]
	if !ok {
		return nil, nil //nolint:nilnil // the Postgres store inner-joins organizations
	}
	return &store.GatewayWithOrgName{Gateway: gateway, OrgName: org.name}, nil
}

func (f *fakeGateways) FindInOrg(_ context.Context, id, orgID string) (*models.Gateway, error) {
	return f.first(func(g models.GatewayRecord) bool { return g.ID == id && g.OrgID == orgID }), nil
}

func (f *fakeGateways) FindByName(_ context.Context, orgID, name string) (*models.Gateway, error) {
	return f.first(func(g models.GatewayRecord) bool { return g.OrgID == orgID && g.Name == name }), nil
}

func (f *fakeGateways) FindByIdentity(_ context.Context, identityID, orgID string) (*models.Gateway, error) {
	return f.first(func(g models.GatewayRecord) bool {
		return g.IdentityID != nil && *g.IdentityID == identityID && (orgID == "" || g.OrgID == orgID)
	}), nil
}

func (f *fakeGateways) ListByOrg(_ context.Context, orgID string) ([]store.GatewayListItem, error) {
	gateways := f.all(func(g models.GatewayRecord) bool { return g.OrgID == orgID })
	f.mu.Lock()
	defer f.mu.Unlock()
	items := make([]store.GatewayListItem, 0, len(gateways))
	for _, gateway := range gateways {
		item := store.GatewayListItem{Gateway: gateway}
		if id := gateway.IdentityID(); id != nil {
			if name, ok := f.identities[*id]; ok {
				item.Identity = &store.GatewayIdentity{ID: *id, Name: name}
			}
		}
		items = append(items, item)
	}
	return items, nil
}

func (f *fakeGateways) ListByIDs(_ context.Context, orgID string, ids []string, _ pgtx.ReadFrom) ([]*models.Gateway, error) {
	return f.all(func(g models.GatewayRecord) bool { return g.OrgID == orgID && slices.Contains(ids, g.ID) }), nil
}

func (f *fakeGateways) ListByRelay(_ context.Context, relayID string) ([]*models.Gateway, error) {
	return f.all(func(g models.GatewayRecord) bool { return g.RelayID != nil && *g.RelayID == relayID }), nil
}

func (f *fakeGateways) CountInOrgTree(_ context.Context, orgID string) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	count := 0
	for _, rec := range f.gateways {
		if (*Fake)(f).sameTree(rec.OrgID, orgID) {
			count++
		}
	}
	return count, nil
}

func (f *fakeGateways) Insert(_ context.Context, gateway *models.Gateway) (*models.Gateway, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec := gateway.Record()
	if f.nameTaken(rec.OrgID, rec.Name, "") {
		return nil, errutil.BadRequest("A gateway named \"%s\" already exists", rec.Name)
	}
	f.gateways[rec.ID] = rec
	return models.RestoreGateway(rec), nil
}

func (f *fakeGateways) UpsertForIdentity(_ context.Context, gateway *models.Gateway) (*models.Gateway, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	in := gateway.Record()
	rec := in
	for _, existing := range f.gateways {
		if existing.IdentityID != nil && in.IdentityID != nil && *existing.IdentityID == *in.IdentityID {
			rec = existing
			rec.OrgID, rec.Name, rec.CLIVersion, rec.CLIVersionReportedAt = in.OrgID, in.Name, in.CLIVersion, in.CLIVersionReportedAt
			rec.RelayID, rec.DirectAddress = in.RelayID, in.DirectAddress
			rec.UpdatedAt = time.Now()
		}
	}
	rec.Heartbeat, rec.DirectHeartbeat = nil, nil
	if f.nameTaken(rec.OrgID, rec.Name, rec.ID) {
		return nil, errutil.BadRequest("A gateway with this name already exists")
	}
	f.gateways[rec.ID] = rec
	return models.RestoreGateway(rec), nil
}

func (f *fakeGateways) Rename(_ context.Context, id, name string) (*models.Gateway, error) {
	f.mu.Lock()
	rec, ok := f.gateways[id]
	taken := ok && f.nameTaken(rec.OrgID, name, id)
	f.mu.Unlock()
	if taken {
		return nil, errutil.BadRequest("A gateway named \"%s\" already exists", name)
	}
	renamed, _ := f.update(id, func(g *models.GatewayRecord) { g.Name = name })
	return renamed, nil
}

func (f *fakeGateways) WriteTransports(_ context.Context, id string, tokenVersion int, write store.TransportWrite) (bool, error) {
	if current := f.first(func(g models.GatewayRecord) bool { return g.ID == id && g.TokenVersion == tokenVersion }); current == nil {
		return false, nil
	}
	_, ok := f.update(id, func(g *models.GatewayRecord) {
		g.RelayID, g.DirectAddress, g.Heartbeat, g.DirectHeartbeat = write.RelayID, write.DirectAddress, write.Heartbeat, write.DirectHeartbeat
		if write.WriteCLIVersion {
			g.CLIVersion, g.CLIVersionReportedAt = write.CLIVersion, write.CLIVersionReportedAt
		}
		if write.RearmOfflineAlert {
			g.HealthAlertedAt = nil
		}
	})
	return ok, nil
}

func (f *fakeGateways) SaveAgentReport(_ context.Context, id string, report store.AgentReport) error {
	if len(report.Capabilities) == 0 {
		report.Capabilities = []byte("{}")
	}
	f.update(id, func(g *models.GatewayRecord) {
		g.Capabilities, g.CLIVersion, g.CLIVersionReportedAt = report.Capabilities, report.CLIVersion, report.CLIVersionReportedAt
	})
	return nil
}

func (f *fakeGateways) RecordProbe(_ context.Context, id string, probe store.Probe) error {
	f.update(id, func(g *models.GatewayRecord) {
		ttl, at := probe.HeartbeatTTL, probe.At
		g.HeartbeatTTL = &ttl
		switch probe.Transport {
		case models.TransportDirect:
			g.DirectHeartbeat = &at
		case models.TransportRelay:
			g.Heartbeat = &at
		}
	})
	return nil
}

func (f *fakeGateways) BumpTokenVersion(_ context.Context, id string) (*int, error) {
	bumped, ok := f.update(id, func(g *models.GatewayRecord) {
		g.TokenVersion++
		g.Heartbeat, g.DirectHeartbeat, g.HeartbeatTTL = nil, nil, nil
	})
	if !ok {
		return nil, nil //nolint:nilnil // absent row is not an error
	}
	version := bumped.TokenVersion()
	return &version, nil
}

func (f *fakeGateways) ClearTransports(_ context.Context, id string) error {
	f.update(id, func(g *models.GatewayRecord) { g.RelayID, g.DirectAddress = nil, nil })
	return nil
}

func (f *fakeGateways) SaveEncryptedPamSessionKey(_ context.Context, id string, encryptedKey []byte) error {
	f.update(id, func(g *models.GatewayRecord) { g.EncryptedPamSessionKey = encryptedKey })
	return nil
}

func (f *fakeGateways) Delete(_ context.Context, id string) (*models.Gateway, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.gateways[id]
	if !ok {
		return nil, nil //nolint:nilnil // absent row is not an error
	}
	if f.inUse[id] {
		return nil, errutil.BadRequest("Failed to delete gateway because it is attached to active resources")
	}
	delete(f.gateways, id)
	f.memberships = slices.DeleteFunc(f.memberships, func(m models.PoolMembership) bool { return m.GatewayID == id })
	return models.RestoreGateway(rec), nil
}

func (f *fakeGateways) ListOfflineDue(_ context.Context) ([]store.OfflineCandidate, error) {
	due := f.all(func(g models.GatewayRecord) bool { return models.RestoreGateway(g).IsOfflineAlertDue(time.Now()) })
	out := make([]store.OfflineCandidate, 0, len(due))
	for _, gateway := range due {
		out = append(out, store.OfflineCandidate{ID: gateway.ID(), OrgID: gateway.OrgID(), Name: gateway.Name()})
	}
	return out, nil
}

func (f *fakeGateways) ClaimOfflineAlerts(_ context.Context, ids []string) ([]store.OfflineClaim, error) {
	now := time.Now()
	claims := []store.OfflineClaim{}
	for _, id := range ids {
		var claim *store.OfflineClaim
		f.update(id, func(g *models.GatewayRecord) {
			gateway := models.RestoreGateway(*g)
			if !gateway.IsOfflineAlertDue(now) {
				return
			}
			claim = &store.OfflineClaim{ID: g.ID, OrgID: g.OrgID, Name: g.Name, LastSeenAt: *gateway.LastSeenAt()}
			g.HealthAlertedAt = &now
		})
		if claim != nil {
			claims = append(claims, *claim)
		}
	}
	return claims, nil
}

func (f *fakeGateways) ListUsageByRootOrg(_ context.Context) ([]store.RootOrgUsage, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	now := time.Now()
	byRoot := map[string]*store.RootOrgUsage{}
	for _, rec := range f.gateways {
		if _, ok := f.orgs[rec.OrgID]; !ok {
			continue
		}
		root := (*Fake)(f).rootOf(rec.OrgID)
		usage, ok := byRoot[root]
		if !ok {
			usage = &store.RootOrgUsage{RootOrgID: root, CLIVersions: []string{}}
			byRoot[root] = usage
		}
		usage.Gateways++
		if models.RestoreGateway(rec).IsReachable(now) {
			usage.ReachableGateways++
		}
		switch {
		case rec.DirectAddress != nil && rec.RelayID != nil:
			usage.DirectAndRelayGateways++
		case rec.DirectAddress != nil:
			usage.DirectOnlyGateways++
		case rec.RelayID != nil:
			usage.RelayOnlyGateways++
		}
		switch {
		case rec.CLIVersion != nil:
			if !slices.Contains(usage.CLIVersions, *rec.CLIVersion) {
				usage.CLIVersions = append(usage.CLIVersions, *rec.CLIVersion)
			}
		case rec.CLIVersionReportedAt != nil:
			usage.GatewaysWithUnreportedCLIVersion++
		default:
			usage.GatewaysWithUnknownCLIVersion++
		}
	}
	out := make([]store.RootOrgUsage, 0, len(byRoot))
	for _, usage := range byRoot {
		sort.Strings(usage.CLIVersions)
		out = append(out, *usage)
	}
	return out, nil
}
