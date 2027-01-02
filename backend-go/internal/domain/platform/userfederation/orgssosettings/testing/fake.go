// Package orgssosettingstest holds the in-memory store and the contract every store must pass.
package orgssosettingstest

import (
	"context"
	"sync"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/userfederation/orgssosettings/models"
	"github.com/infisical/api/internal/domain/platform/userfederation/orgssosettings/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type FakeStore struct {
	mu   sync.Mutex
	orgs map[uuid.UUID]models.Record
}

var _ store.Store = (*FakeStore)(nil)

func NewFakeStore() *FakeStore { return &FakeStore{orgs: map[uuid.UUID]models.Record{}} }

// AddOrg adds an organization with the default settings and returns its ID.
func (f *FakeStore) AddOrg() uuid.UUID {
	id := uuid.New()
	f.Put(models.Record{OrgID: id, SsoMfaTrust: models.MFATrustNone})
	return id
}

func (f *FakeStore) Put(rec models.Record) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.orgs[rec.OrgID] = rec
}

// Snapshot captures the state and returns a function that puts it back (for pgtx.NewInMemoryRunner).
func (f *FakeStore) Snapshot() func() {
	f.mu.Lock()
	defer f.mu.Unlock()
	saved := make(map[uuid.UUID]models.Record, len(f.orgs))
	for id, rec := range f.orgs {
		saved[id] = rec
	}
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.orgs = saved
	}
}

func (f *FakeStore) FindByOrgID(_ context.Context, orgID uuid.UUID, _ pgtx.ReadFrom) (*models.Settings, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.orgs[orgID]
	if !ok {
		return nil, nil //nolint:nilnil // absent row is not an error, see store.Store
	}
	return models.Restore(rec), nil
}

func (f *FakeStore) FindByOrgIDForUpdate(ctx context.Context, orgID uuid.UUID) (*models.Settings, error) {
	return f.FindByOrgID(ctx, orgID, pgtx.Primary)
}

func (f *FakeStore) SaveSignInSettings(_ context.Context, settings *models.Settings) (*models.Settings, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.orgs[settings.OrgID()]
	if !ok {
		return nil, nil //nolint:nilnil // absent row is not an error, see store.Store
	}
	next := settings.Record()
	rec.AuthEnforced, rec.GoogleSsoAuthEnforced = next.AuthEnforced, next.GoogleSsoAuthEnforced
	rec.BypassOrgAuthEnabled, rec.SsoMfaTrust, rec.TrustSsoEmails = next.BypassOrgAuthEnabled, next.SsoMfaTrust, next.TrustSsoEmails
	f.orgs[rec.OrgID] = rec
	return models.Restore(rec), nil
}

func (f *FakeStore) SaveEnforcementDisabled(_ context.Context, settings *models.Settings) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if rec, ok := f.orgs[settings.OrgID()]; ok {
		rec.AuthEnforced, rec.ScimEnabled = settings.IsSsoEnforced(), settings.IsScimEnabled()
		f.orgs[rec.OrgID] = rec
	}
	return nil
}

func (f *FakeStore) SaveGoogleSsoLastUsed(_ context.Context, settings *models.Settings) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if rec, ok := f.orgs[settings.OrgID()]; ok {
		rec.GoogleSsoAuthLastUsed = settings.Record().GoogleSsoAuthLastUsed
		f.orgs[rec.OrgID] = rec
	}
	return nil
}
