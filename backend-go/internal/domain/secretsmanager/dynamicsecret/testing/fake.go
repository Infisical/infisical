// Package dynamicsecrettest holds the in-memory store and the store contract both stores must pass.
package dynamicsecrettest

import (
	"context"
	"sort"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/dynamicsecret/models"
	"github.com/infisical/api/internal/domain/secretsmanager/dynamicsecret/store"
)

// Fake is an in-memory store.Store.
type Fake struct {
	mu     sync.Mutex
	now    func() time.Time
	byID   map[uuid.UUID]models.Record
	leases map[uuid.UUID]models.LeaseRecord
}

var _ store.Store = (*Fake)(nil)

// NewFake returns an empty in-memory store.
func NewFake() *Fake {
	return &Fake{now: time.Now, byID: map[uuid.UUID]models.Record{}, leases: map[uuid.UUID]models.LeaseRecord{}}
}

// DynamicSecrets returns every stored dynamic secret, for tests asserting state did not change.
func (f *Fake) DynamicSecrets() []models.Record {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]models.Record, 0, len(f.byID))
	for _, rec := range f.byID {
		out = append(out, rec)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out
}

// Leases returns every stored lease, for tests asserting state did not change.
func (f *Fake) Leases() []models.LeaseRecord {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.sortedLeases(func(models.LeaseRecord) bool { return true })
}

func (f *Fake) sortedLeases(keep func(models.LeaseRecord) bool) []models.LeaseRecord {
	var out []models.LeaseRecord
	for _, rec := range f.leases {
		if keep(rec) {
			out = append(out, rec)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if !out[i].CreatedAt.Equal(out[j].CreatedAt) {
			return out[i].CreatedAt.Before(out[j].CreatedAt)
		}
		return out[i].ID.String() < out[j].ID.String()
	})
	return out
}

func withMetadataIDs(entries []models.MetadataEntry) []models.MetadataEntry {
	out := make([]models.MetadataEntry, len(entries))
	for i, m := range entries {
		out[i] = models.MetadataEntry{ID: uuid.NewString(), Key: m.Key, Value: m.Value}
	}
	return out
}

func (f *Fake) Create(_ context.Context, _ uuid.UUID, ds *models.DynamicSecret) (*models.DynamicSecret, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec := ds.Record()
	for _, other := range f.byID {
		if other.FolderID == rec.FolderID && other.Name == rec.Name {
			return nil, store.ErrNameTaken
		}
	}
	now := f.now()
	rec.CreatedAt, rec.UpdatedAt = now, now
	rec.Metadata = withMetadataIDs(rec.Metadata)
	f.byID[rec.ID] = rec
	return models.Restore(rec), nil
}

func (f *Fake) FindByID(_ context.Context, id uuid.UUID) (*models.DynamicSecret, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.byID[id]
	if !ok {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	return models.Restore(rec), nil
}

func (f *Fake) FindByName(_ context.Context, folderID uuid.UUID, name string) (*models.DynamicSecret, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, rec := range f.byID {
		if rec.FolderID == folderID && rec.Name == name {
			return models.Restore(rec), nil
		}
	}
	return nil, nil //nolint:nilnil // absent row is not an error, see Store
}

func (f *Fake) ListByFolder(_ context.Context, folderID uuid.UUID) ([]*models.DynamicSecret, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var recs []models.Record
	for _, rec := range f.byID {
		if rec.FolderID == folderID {
			recs = append(recs, rec)
		}
	}
	sort.Slice(recs, func(i, j int) bool {
		if !recs[i].CreatedAt.Equal(recs[j].CreatedAt) {
			return recs[i].CreatedAt.Before(recs[j].CreatedAt)
		}
		return recs[i].ID.String() < recs[j].ID.String()
	})
	out := make([]*models.DynamicSecret, len(recs))
	for i, rec := range recs {
		out[i] = models.Restore(rec)
	}
	return out, nil
}

func (f *Fake) Save(_ context.Context, ds *models.DynamicSecret) (*models.DynamicSecret, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec := ds.Record()
	stored, ok := f.byID[rec.ID]
	if !ok {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	for _, other := range f.byID {
		if other.ID != rec.ID && other.FolderID == rec.FolderID && other.Name == rec.Name {
			return nil, store.ErrNameTaken
		}
	}
	stored.Name, stored.DefaultTTL, stored.MaxTTL = rec.Name, rec.DefaultTTL, rec.MaxTTL
	stored.EncryptedInput, stored.UsernameTemplate = rec.EncryptedInput, rec.UsernameTemplate
	stored.GatewayID, stored.GatewayV2ID, stored.GatewayPoolID = rec.GatewayID, rec.GatewayV2ID, rec.GatewayPoolID
	stored.Status, stored.StatusDetails = rec.Status, rec.StatusDetails
	stored.UpdatedAt = f.now()
	f.byID[rec.ID] = stored
	return models.Restore(stored), nil
}

func (f *Fake) ReplaceMetadata(_ context.Context, _, id uuid.UUID, entries []models.MetadataEntry) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if rec, ok := f.byID[id]; ok {
		rec.Metadata = withMetadataIDs(entries)
		f.byID[id] = rec
	}
	return nil
}

func (f *Fake) Delete(_ context.Context, id uuid.UUID) (*models.DynamicSecret, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.byID[id]
	if !ok {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	delete(f.byID, id)
	for leaseID, lease := range f.leases {
		if lease.DynamicSecretID == id {
			delete(f.leases, leaseID)
		}
	}
	return models.Restore(rec), nil
}

func (f *Fake) SetRevocationFailing(_ context.Context, id uuid.UUID, failing bool) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.byID[id]
	if !ok || rec.RevocationFailing == failing {
		return false, nil
	}
	rec.RevocationFailing = failing
	f.byID[id] = rec
	return true, nil
}

func (f *Fake) CreateLease(_ context.Context, lease *models.Lease) (*models.Lease, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec := lease.Record()
	now := f.now()
	rec.CreatedAt, rec.UpdatedAt = now, now
	f.leases[rec.ID] = rec
	return models.RestoreLease(rec), nil
}

func (f *Fake) FindLease(_ context.Context, id uuid.UUID) (*models.Lease, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.leases[id]
	if !ok {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	return models.RestoreLease(rec), nil
}

func (f *Fake) ListLeases(_ context.Context, dynamicSecretID uuid.UUID) ([]*models.Lease, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	recs := f.sortedLeases(func(rec models.LeaseRecord) bool { return rec.DynamicSecretID == dynamicSecretID })
	out := make([]*models.Lease, len(recs))
	for i, rec := range recs {
		out[i] = models.RestoreLease(rec)
	}
	return out, nil
}

func (f *Fake) CountLeases(_ context.Context, dynamicSecretID uuid.UUID) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.sortedLeases(func(rec models.LeaseRecord) bool { return rec.DynamicSecretID == dynamicSecretID })), nil
}

func (f *Fake) SaveLease(_ context.Context, lease *models.Lease) (*models.Lease, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec := lease.Record()
	stored, ok := f.leases[rec.ID]
	if !ok {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	stored.ExpireAt, stored.ExternalEntityID = rec.ExpireAt, rec.ExternalEntityID
	stored.Status, stored.StatusDetails = rec.Status, rec.StatusDetails
	stored.UpdatedAt = f.now()
	f.leases[rec.ID] = stored
	return models.RestoreLease(stored), nil
}

func (f *Fake) DeleteLease(_ context.Context, id uuid.UUID) (*models.Lease, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.leases[id]
	if !ok {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	delete(f.leases, id)
	return models.RestoreLease(rec), nil
}

// Snapshot copies the store's state and returns a function that puts it back, for pgtx.NewInMemoryRunner.
func (f *Fake) Snapshot() (restore func()) {
	f.mu.Lock()
	defer f.mu.Unlock()
	byID := make(map[uuid.UUID]models.Record, len(f.byID))
	for id, rec := range f.byID {
		byID[id] = rec
	}
	leases := make(map[uuid.UUID]models.LeaseRecord, len(f.leases))
	for id, rec := range f.leases {
		leases[id] = rec
	}
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.byID, f.leases = byID, leases
	}
}
