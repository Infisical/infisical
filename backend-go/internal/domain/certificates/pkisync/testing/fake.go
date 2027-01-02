// Package pkisynctest provides an in-memory PKI sync store and the contract every store must meet.
package pkisynctest

import (
	"context"
	"maps"
	"slices"
	"sort"
	"sync"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/pkisync/models"
	"github.com/infisical/api/internal/domain/certificates/pkisync/store"
)

// LinkedCertificate is a certificate link seeded into a store, with whether the certificate was deleted.
type LinkedCertificate struct {
	models.SyncedCertificate
	Deleted bool
}

// FakeStore is an in-memory store.Store.
type FakeStore struct {
	mu           sync.Mutex
	syncs        map[uuid.UUID]models.Sync
	links        []LinkedCertificate
	certificates map[uuid.UUID]CertificateFixture
	applications map[uuid.UUID]ApplicationFixture
	profileSlugs map[uuid.UUID]string
}

func NewFakeStore() *FakeStore {
	return &FakeStore{
		syncs: map[uuid.UUID]models.Sync{}, certificates: map[uuid.UUID]CertificateFixture{},
		applications: map[uuid.UUID]ApplicationFixture{}, profileSlugs: map[uuid.UUID]string{},
	}
}

var _ store.Store = (*FakeStore)(nil)

func (f *FakeStore) AddSync(s models.Sync) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.syncs[s.ID] = s
}

func (f *FakeStore) AddCertificate(c LinkedCertificate) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.links = append(f.links, c)
}

func (f *FakeStore) FindByID(_ context.Context, id uuid.UUID) (*models.Sync, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	s, ok := f.syncs[id]
	if !ok {
		return nil, nil //nolint:nilnil // absent sync
	}
	return &s, nil
}

func (f *FakeStore) List(_ context.Context, filter store.ListFilter) ([]*models.Sync, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := []*models.Sync{}
	for _, s := range f.syncs {
		if s.ProjectID != filter.ProjectID {
			continue
		}
		if filter.ApplicationID != nil && (s.ApplicationID == nil || *s.ApplicationID != *filter.ApplicationID) {
			continue
		}
		if filter.IDs != nil && !slices.Contains(filter.IDs, s.ID) {
			continue
		}
		if filter.Destination != nil && s.Destination != *filter.Destination {
			continue
		}
		s := s
		out = append(out, &s)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].CreatedAt.Before(out[j].CreatedAt) })
	return out, nil
}

func isDefault(c models.SyncedCertificate) bool {
	v, ok := c.Metadata["isDefault"].(bool)
	return ok && v
}

func (f *FakeStore) ListCertificates(_ context.Context, syncID uuid.UUID, offset, limit int) ([]models.SyncedCertificate, int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	matched := []models.SyncedCertificate{}
	for _, l := range f.links {
		if l.SyncID != syncID || l.Deleted {
			continue
		}
		c := l.SyncedCertificate
		if s, ok := f.syncs[syncID]; ok {
			name, dest := s.Name, string(s.Destination)
			c.SyncName, c.SyncDestination = &name, &dest
		}
		matched = append(matched, c)
	}
	sort.SliceStable(matched, func(i, j int) bool {
		if isDefault(matched[i]) != isDefault(matched[j]) {
			return isDefault(matched[i])
		}
		return matched[i].CreatedAt.After(matched[j].CreatedAt)
	})
	total := len(matched)
	if offset > total {
		offset = total
	}
	end := min(offset+limit, total)
	return matched[offset:end], total, nil
}

// LockProjectDeletes has nothing to serialize in memory: the fake's mutex already does.
func (f *FakeStore) LockProjectDeletes(context.Context, string) error { return nil }

func (f *FakeStore) Delete(_ context.Context, id uuid.UUID) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if _, ok := f.syncs[id]; !ok {
		return false, nil
	}
	delete(f.syncs, id)
	kept := f.links[:0]
	for _, l := range f.links {
		if l.SyncID != id {
			kept = append(kept, l)
		}
	}
	f.links = kept
	return true, nil
}

// Snapshot captures the fake's state and returns a function that puts it back.
func (f *FakeStore) Snapshot() (restore func()) {
	f.mu.Lock()
	defer f.mu.Unlock()
	syncs := make(map[uuid.UUID]models.Sync, len(f.syncs))
	for k, v := range f.syncs {
		syncs[k] = v
	}
	links := slices.Clone(f.links)
	certificates := maps.Clone(f.certificates)
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.syncs, f.links, f.certificates = syncs, links, certificates
	}
}

func (f *FakeStore) MarkSyncPending(_ context.Context, id uuid.UUID) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	s, ok := f.syncs[id]
	if !ok {
		return nil
	}
	pending := "pending"
	s.LastSync.Status, s.LastSync.Message = &pending, nil
	f.syncs[id] = s
	return nil
}
