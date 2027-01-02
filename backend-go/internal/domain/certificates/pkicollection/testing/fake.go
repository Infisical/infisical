// Package pkicollectiontest holds an in-memory PKI collection store and the contract every store meets.
package pkicollectiontest

import (
	"context"
	"maps"
	"slices"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/pkicollection/models"
	"github.com/infisical/api/internal/domain/certificates/pkicollection/store"
)

type FakeStore struct {
	mu          sync.Mutex
	collections map[uuid.UUID]models.CollectionRecord
	items       map[uuid.UUID]models.ItemRecord
	clock       time.Time
}

func NewFakeStore() *FakeStore {
	return &FakeStore{collections: map[uuid.UUID]models.CollectionRecord{}, items: map[uuid.UUID]models.ItemRecord{}, clock: time.Now()}
}

var _ store.Store = (*FakeStore)(nil)

// now advances by a millisecond per call so creation order is also time order.
func (f *FakeStore) now() time.Time {
	f.clock = f.clock.Add(time.Millisecond)
	return f.clock
}

func (f *FakeStore) FindByID(_ context.Context, id uuid.UUID) (*models.Collection, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r, ok := f.collections[id]
	if !ok {
		return nil, nil
	}
	return models.RestoreCollection(r), nil
}

func (f *FakeStore) Create(_ context.Context, c *models.Collection) (*models.Collection, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r := c.Record()
	r.ID = uuid.New()
	r.CreatedAt = f.now()
	r.UpdatedAt = r.CreatedAt
	f.collections[r.ID] = r
	return models.RestoreCollection(r), nil
}

func (f *FakeStore) Update(_ context.Context, c *models.Collection) (*models.Collection, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	next := c.Record()
	r, ok := f.collections[next.ID]
	if !ok {
		return nil, nil
	}
	r.Name, r.Description, r.UpdatedAt = next.Name, next.Description, f.now()
	f.collections[r.ID] = r
	return models.RestoreCollection(r), nil
}

func (f *FakeStore) Delete(_ context.Context, id uuid.UUID) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.collections, id)
	for itemID, it := range f.items {
		if it.CollectionID == id {
			delete(f.items, itemID)
		}
	}
	return nil
}

func (f *FakeStore) FindItem(_ context.Context, collectionID, itemID uuid.UUID) (*models.Item, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r, ok := f.items[itemID]
	if !ok || r.CollectionID != collectionID {
		return nil, nil
	}
	return models.RestoreItem(r)
}

func (f *FakeStore) FindItemFor(_ context.Context, collectionID uuid.UUID, itemType models.ItemType, targetID uuid.UUID) (*models.Item, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, r := range f.items {
		if r.CollectionID != collectionID {
			continue
		}
		ref := r.CertID
		if itemType == models.ItemTypeCA {
			ref = r.CAID
		}
		if ref != nil && *ref == targetID {
			return models.RestoreItem(r)
		}
	}
	return nil, nil
}

func (f *FakeStore) CreateItem(_ context.Context, it *models.Item) (*models.Item, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r := it.Record()
	r.ID = uuid.New()
	r.CreatedAt = f.now()
	r.UpdatedAt = r.CreatedAt
	f.items[r.ID] = r
	return models.RestoreItem(r)
}

func (f *FakeStore) DeleteItem(_ context.Context, id uuid.UUID) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.items, id)
	return nil
}

// ListItems leaves the CA and certificate details empty: those live in other domains' tables.
func (f *FakeStore) ListItems(_ context.Context, collectionID uuid.UUID, filter store.ItemFilter) ([]models.ListedItem, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var matched []models.ItemRecord
	for _, r := range f.items {
		if r.CollectionID != collectionID {
			continue
		}
		if filter.Type != nil && (*filter.Type == models.ItemTypeCA) != (r.CAID != nil) {
			continue
		}
		matched = append(matched, r)
	}
	slices.SortFunc(matched, func(a, b models.ItemRecord) int { return b.CreatedAt.Compare(a.CreatedAt) })
	if filter.Offset > 0 {
		matched = matched[min(filter.Offset, len(matched)):]
	}
	if filter.Limit > 0 {
		matched = matched[:min(filter.Limit, len(matched))]
	}
	out := make([]models.ListedItem, 0, len(matched))
	for _, r := range matched {
		it, err := models.RestoreItem(r)
		if err != nil {
			return nil, err
		}
		out = append(out, models.ListedItem{Item: it})
	}
	return out, nil
}

func (f *FakeStore) CountItems(_ context.Context, collectionID uuid.UUID) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, r := range f.items {
		if r.CollectionID == collectionID {
			n++
		}
	}
	return n, nil
}

// Snapshot returns a function restoring the store as it is now, for pgtx.NewInMemoryRunner.
func (f *FakeStore) Snapshot() func() {
	f.mu.Lock()
	defer f.mu.Unlock()
	collections, items := maps.Clone(f.collections), maps.Clone(f.items)
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.collections, f.items = collections, items
	}
}
