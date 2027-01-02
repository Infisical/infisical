// Package secretsharingtest holds the in-memory store and the contract every store must pass.
package secretsharingtest

import (
	"context"
	"slices"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretsharing/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretsharing/store"
)

type assetKey struct {
	org  uuid.UUID
	kind models.AssetType
}

type FakeStore struct {
	mu      sync.Mutex
	secrets map[uuid.UUID]models.Record
	assets  map[assetKey]models.Asset
	clock   time.Time
}

var (
	_ store.Store      = (*FakeStore)(nil)
	_ store.AssetStore = (*FakeStore)(nil)
)

func NewFakeStore() *FakeStore {
	return &FakeStore{secrets: map[uuid.UUID]models.Record{}, assets: map[assetKey]models.Asset{}, clock: time.Unix(1700000000, 0)}
}

// Snapshot captures the current state; calling the result restores it.
func (f *FakeStore) Snapshot() func() {
	f.mu.Lock()
	defer f.mu.Unlock()
	secrets, assets := cloneMap(f.secrets), cloneMap(f.assets)
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.secrets, f.assets = secrets, assets
	}
}

func cloneMap[K comparable, V any](m map[K]V) map[K]V {
	out := make(map[K]V, len(m))
	for k, v := range m {
		out[k] = v
	}
	return out
}

// Len counts the stored shares, for tests asserting nothing was written.
func (f *FakeStore) Len() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.secrets)
}

func (f *FakeStore) tick() time.Time {
	f.clock = f.clock.Add(time.Second)
	return f.clock
}

func (f *FakeStore) Create(_ context.Context, rec models.Record) (*models.SharedSecret, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec.ID = uuid.New()
	rec.CreatedAt = f.tick()
	rec.UpdatedAt = rec.CreatedAt
	rec.AuthorizedEmails = slices.Clone(rec.AuthorizedEmails)
	f.secrets[rec.ID] = rec
	return models.Restore(rec), nil
}

func (f *FakeStore) FindShare(_ context.Context, identifier string, typed bool) (*models.SharedSecret, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, rec := range f.secrets {
		if rec.Identifier != nil && *rec.Identifier == identifier && (!typed || rec.Type == models.TypeShare) {
			return models.Restore(rec), nil
		}
	}
	return nil, nil //nolint:nilnil // absent row
}

func matches(rec models.Record, owner store.Owner) bool {
	if rec.OrgID == nil || *rec.OrgID != owner.OrgID || rec.Type != owner.Type {
		return false
	}
	switch {
	case owner.UserID != nil:
		return rec.UserID != nil && *rec.UserID == *owner.UserID
	case owner.IdentityID != nil:
		return rec.IdentityID != nil && *rec.IdentityID == *owner.IdentityID
	}
	return true
}

func (f *FakeStore) owned(owner store.Owner) []models.Record {
	var out []models.Record
	for _, rec := range f.secrets {
		if matches(rec, owner) {
			out = append(out, rec)
		}
	}
	slices.SortFunc(out, func(a, b models.Record) int { return b.CreatedAt.Compare(a.CreatedAt) })
	return out
}

func (f *FakeStore) ListByOwner(_ context.Context, owner store.Owner, offset, limit int) ([]*models.SharedSecret, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	recs := f.owned(owner)
	var out []*models.SharedSecret
	for i := offset; i < len(recs) && i < offset+limit; i++ {
		out = append(out, models.Restore(recs[i]))
	}
	return out, nil
}

func (f *FakeStore) CountByOwner(_ context.Context, owner store.Owner) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.owned(owner)), nil
}

func (f *FakeStore) Scrub(_ context.Context, id uuid.UUID) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if rec, ok := f.secrets[id]; ok {
		rec.EncryptedSecret = nil
		rec.UpdatedAt = f.tick()
		f.secrets[id] = rec
	}
	return nil
}

func (f *FakeStore) RecordView(_ context.Context, id uuid.UUID) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.secrets[id]
	if !ok {
		return nil
	}
	now := f.tick()
	rec.LastViewedAt, rec.UpdatedAt = &now, now
	if rec.ExpiresAfterViews != nil && *rec.ExpiresAfterViews != 0 {
		left := *rec.ExpiresAfterViews - 1
		rec.ExpiresAfterViews = &left
	}
	f.secrets[id] = rec
	return nil
}

func (f *FakeStore) Delete(_ context.Context, id uuid.UUID) (*models.SharedSecret, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.secrets[id]
	if !ok {
		return nil, nil //nolint:nilnil // absent row
	}
	delete(f.secrets, id)
	return models.Restore(rec), nil
}

func (f *FakeStore) LockAccess(context.Context, string) error { return nil }

func (f *FakeStore) FindAsset(_ context.Context, orgID uuid.UUID, assetType models.AssetType) (*models.Asset, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	asset, ok := f.assets[assetKey{orgID, assetType}]
	if !ok {
		return nil, nil //nolint:nilnil // absent row
	}
	return &asset, nil
}

func (f *FakeStore) ListAssetTypes(_ context.Context, orgID uuid.UUID) ([]models.AssetType, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []models.AssetType
	for _, kind := range []models.AssetType{models.AssetBrandLogo, models.AssetBrandFavicon} {
		if _, ok := f.assets[assetKey{orgID, kind}]; ok {
			out = append(out, kind)
		}
	}
	return out, nil
}

func (f *FakeStore) UpsertAsset(_ context.Context, orgID uuid.UUID, assetType models.AssetType, asset models.Asset) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	asset.Data = slices.Clone(asset.Data)
	f.assets[assetKey{orgID, assetType}] = asset
	return nil
}

func (f *FakeStore) DeleteAssets(_ context.Context, orgID uuid.UUID, assetType models.AssetType) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.assets, assetKey{orgID, assetType})
	return nil
}
