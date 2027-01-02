// Package organizationstest has the in-memory organization store and the contract every store passes.
package organizationstest

import (
	"context"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/organizations/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type FakeStore struct {
	mu            sync.Mutex
	orgs          map[uuid.UUID]models.View
	ai            map[uuid.UUID]models.AiSettings
	billingActors []BillingActor
	adminMembers  map[uuid.UUID][]models.InstanceAdminOrgMember
}

func NewFakeStore() *FakeStore {
	return &FakeStore{orgs: map[uuid.UUID]models.View{}, ai: map[uuid.UUID]models.AiSettings{}}
}

// Seed describes an organization a test starts from. A zero RootOrgID makes a root organization.
type Seed struct {
	Name                 string
	RootOrgID            uuid.UUID
	ParentOrgID          uuid.UUID
	UserTokenExpiration  string
	OnOldPrivilegeSystem bool
	EnforceMfa           bool
}

func (f *FakeStore) Add(seed Seed) uuid.UUID {
	f.mu.Lock()
	defer f.mu.Unlock()
	now := time.Now().UTC().Truncate(time.Millisecond)
	view := models.View{
		ID: uuid.New(), Name: seed.Name, Slug: seed.Name, CreatedAt: now, UpdatedAt: now,
		DefaultMembershipRole: "member", SsoMfaTrust: "none", ShouldUseNewPrivilegeSystem: !seed.OnOldPrivilegeSystem,
		EnforceMfa: seed.EnforceMfa, McpEnabled: true,
	}
	if seed.RootOrgID != uuid.Nil {
		view.RootOrgID, view.ParentOrgID = &seed.RootOrgID, &seed.RootOrgID
		if seed.ParentOrgID != uuid.Nil {
			view.ParentOrgID = &seed.ParentOrgID
		}
	}
	if seed.UserTokenExpiration != "" {
		view.UserTokenExpiration = &seed.UserTokenExpiration
	}
	f.orgs[view.ID] = view
	return view.ID
}

func (f *FakeStore) Find(_ context.Context, id uuid.UUID, _ pgtx.ReadFrom) (*models.Organization, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	view, ok := f.orgs[id]
	if !ok {
		return nil, nil //nolint:nilnil // absent row is not an error, see store.Store
	}
	return restoreView(&view), nil
}

func restoreView(view *models.View) *models.Organization {
	return models.Restore(models.Record{
		ID: view.ID, Name: view.Name, Slug: view.Slug, RootOrgID: view.RootOrgID, ParentOrgID: view.ParentOrgID,
		ShouldUseNewPrivilegeSystem:         view.ShouldUseNewPrivilegeSystem,
		PrivilegeUpgradeInitiatedAt:         view.PrivilegeUpgradeInitiatedAt,
		PrivilegeUpgradeInitiatedByUsername: view.PrivilegeUpgradeInitiatedByUsername,
		CreatedAt:                           view.CreatedAt, UpdatedAt: view.UpdatedAt,
	})
}

func (f *FakeStore) FindRootOrgID(_ context.Context, id uuid.UUID) (*uuid.UUID, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	view, ok := f.orgs[id]
	if !ok {
		return nil, nil //nolint:nilnil // absent row is not an error, see store.Store
	}
	if view.RootOrgID != nil {
		return view.RootOrgID, nil
	}
	return &view.ID, nil
}

func (f *FakeStore) FindView(_ context.Context, id uuid.UUID, _ pgtx.ReadFrom) (*models.View, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	view, ok := f.orgs[id]
	if !ok {
		return nil, nil //nolint:nilnil // absent row is not an error, see store.Store
	}
	return &view, nil
}

func (f *FakeStore) ListViewsByIDs(_ context.Context, ids []uuid.UUID) ([]models.View, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	views := []models.View{}
	for _, id := range ids {
		if view, ok := f.orgs[id]; ok {
			views = append(views, view)
		}
	}
	return views, nil
}

func (f *FakeStore) SavePrivilegeSystemUpgrade(_ context.Context, org *models.Organization) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	view, ok := f.orgs[org.ID()]
	if !ok || view.ShouldUseNewPrivilegeSystem {
		return false, nil
	}
	rec := org.Record()
	view.ShouldUseNewPrivilegeSystem = rec.ShouldUseNewPrivilegeSystem
	view.PrivilegeUpgradeInitiatedAt = rec.PrivilegeUpgradeInitiatedAt
	view.PrivilegeUpgradeInitiatedByUsername = rec.PrivilegeUpgradeInitiatedByUsername
	f.orgs[org.ID()] = view
	return true, nil
}
