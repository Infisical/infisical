// Package pkisynctest provides an in-memory PKI sync store and the contract every store must meet.
package pkisynctest

import (
	"context"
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
	mu    sync.Mutex
	syncs map[uuid.UUID]models.Sync
	links []LinkedCertificate
}

func NewFakeStore() *FakeStore { return &FakeStore{syncs: map[uuid.UUID]models.Sync{}} }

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
