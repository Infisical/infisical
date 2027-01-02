// Package inventoryviewtest holds an in-memory inventory view store and the contract every store meets.
package inventoryviewtest

import (
	"context"
	"maps"
	"sort"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/inventoryview/models"
	"github.com/infisical/api/internal/domain/certificates/inventoryview/store"
)

type FakeStore struct {
	mu    sync.Mutex
	views map[uuid.UUID]models.Record
}

func NewFakeStore() *FakeStore { return &FakeStore{views: map[uuid.UUID]models.Record{}} }

var _ store.Store = (*FakeStore)(nil)

func sameScope(a, b models.Record) bool {
	if a.ProjectID != b.ProjectID || (a.ApplicationID == nil) != (b.ApplicationID == nil) {
		return false
	}
	return a.ApplicationID == nil || *a.ApplicationID == *b.ApplicationID
}

// taken mirrors the two partial unique indexes: shared names per scope, personal names per scope and creator.
func (f *FakeStore) taken(r models.Record) bool {
	for _, o := range f.views {
		if o.ID == r.ID || !sameScope(o, r) || o.Name != r.Name || o.IsShared != r.IsShared {
			continue
		}
		if r.IsShared {
			return true
		}
		if o.CreatedByUserID != nil && r.CreatedByUserID != nil && *o.CreatedByUserID == *r.CreatedByUserID {
			return true
		}
	}
	return false
}

func (f *FakeStore) FindByID(_ context.Context, id uuid.UUID) (*models.View, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r, ok := f.views[id]
	if !ok {
		return nil, nil
	}
	return models.RestoreView(r), nil
}

func (f *FakeStore) ListVisible(_ context.Context, projectID string, userID uuid.UUID, applicationID *uuid.UUID) ([]*models.View, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	scope := models.Record{ProjectID: projectID, ApplicationID: applicationID}
	var rs []models.Record
	for _, r := range f.views {
		if !sameScope(r, scope) {
			continue
		}
		if r.IsShared || (r.CreatedByUserID != nil && *r.CreatedByUserID == userID) {
			rs = append(rs, r)
		}
	}
	sort.Slice(rs, func(i, j int) bool { return rs[i].Name < rs[j].Name })
	out := make([]*models.View, 0, len(rs))
	for _, r := range rs {
		out = append(out, models.RestoreView(r))
	}
	return out, nil
}

func (f *FakeStore) Create(_ context.Context, v *models.View) (*models.View, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r := v.Record()
	if f.taken(r) {
		return nil, store.ErrDuplicateName
	}
	r.CreatedAt, r.UpdatedAt = time.Now(), time.Now()
	f.views[r.ID] = r
	return models.RestoreView(r), nil
}

func (f *FakeStore) Update(_ context.Context, v *models.View) (*models.View, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	next := v.Record()
	r, ok := f.views[next.ID]
	if !ok {
		return nil, nil
	}
	if f.taken(next) {
		return nil, store.ErrDuplicateName
	}
	r.Name, r.Filters, r.Columns, r.IsShared, r.UpdatedAt = next.Name, next.Filters, next.Columns, next.IsShared, time.Now()
	f.views[r.ID] = r
	return models.RestoreView(r), nil
}

func (f *FakeStore) Delete(_ context.Context, id uuid.UUID) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.views, id)
	return nil
}

// Snapshot returns a function restoring the views as they are now.
func (f *FakeStore) Snapshot() func() {
	f.mu.Lock()
	defer f.mu.Unlock()
	saved := maps.Clone(f.views)
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.views = saved
	}
}
