package gatewaytest

import (
	"context"

	"github.com/infisical/api/internal/domain/platform/gateway/models"
	"github.com/infisical/api/internal/domain/platform/gateway/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// FakeCAs is the in-memory state behind the certificate authority stores.
type FakeCAs struct {
	instanceRelay *models.InstanceRelayCA
	orgRelay      map[string]*models.OrgRelayCA
	orgGateway    map[string]*models.OrgGatewayCA
}

func NewFakeCAs() *FakeCAs {
	return &FakeCAs{orgRelay: map[string]*models.OrgRelayCA{}, orgGateway: map[string]*models.OrgGatewayCA{}}
}

// Snapshot captures the state and returns a function that puts it back, for pgtx.NewInMemoryRunner.
func (f *FakeCAs) Snapshot() func() {
	saved := *f
	saved.orgRelay, saved.orgGateway = cloneMap(f.orgRelay), cloneMap(f.orgGateway)
	return func() { *f = saved }
}

func (f *FakeCAs) InstanceRelay() store.InstanceRelayCAs { return (*fakeInstanceRelayCAs)(f) }
func (f *FakeCAs) OrgRelay() store.OrgRelayCAs           { return (*fakeOrgRelayCAs)(f) }
func (f *FakeCAs) OrgGateway() store.OrgGatewayCAs       { return (*fakeOrgGatewayCAs)(f) }

type fakeInstanceRelayCAs FakeCAs

func (f *fakeInstanceRelayCAs) Find(context.Context, pgtx.ReadFrom) (*models.InstanceRelayCA, error) {
	return f.instanceRelay, nil
}

func (f *fakeInstanceRelayCAs) Insert(_ context.Context, ca *models.InstanceRelayCA) error {
	f.instanceRelay = ca
	return nil
}

type fakeOrgRelayCAs FakeCAs

func (f *fakeOrgRelayCAs) FindByOrg(_ context.Context, orgID string, _ pgtx.ReadFrom) (*models.OrgRelayCA, error) {
	return f.orgRelay[orgID], nil
}

func (f *fakeOrgRelayCAs) Insert(_ context.Context, ca *models.OrgRelayCA) error {
	f.orgRelay[ca.OrgID] = ca
	return nil
}

type fakeOrgGatewayCAs FakeCAs

func (f *fakeOrgGatewayCAs) FindByOrg(_ context.Context, orgID string, _ pgtx.ReadFrom) (*models.OrgGatewayCA, error) {
	return f.orgGateway[orgID], nil
}

func (f *fakeOrgGatewayCAs) Insert(_ context.Context, ca *models.OrgGatewayCA) error {
	f.orgGateway[ca.OrgID] = ca
	return nil
}

// NoLocks is store.Locks for the in-memory stores, which a unit test drives from one goroutine.
type NoLocks struct{}

func (NoLocks) InstanceRelayCAInit(context.Context) error      { return nil }
func (NoLocks) OrgGatewayCAInit(context.Context, string) error { return nil }
func (NoLocks) OrgRelayCAInit(context.Context, string) error   { return nil }
func (NoLocks) PamSessionKey(context.Context, string) error    { return nil }
func (NoLocks) CreateGateway(context.Context, string) error    { return nil }
