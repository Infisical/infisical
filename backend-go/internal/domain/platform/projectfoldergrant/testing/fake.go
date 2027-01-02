package projectfoldergranttest

import (
	"context"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/projectfoldergrant/models"
	"github.com/infisical/api/internal/domain/platform/projectfoldergrant/store"
	"github.com/infisical/api/internal/platform/errutil"
)

type FakeStore struct {
	mu                 sync.Mutex
	grants             map[uuid.UUID]*models.Grant
	outgoing, incoming models.Listing
	usage              map[store.UsageQuery]models.Usage
}

func NewFakeStore() *FakeStore {
	return &FakeStore{grants: make(map[uuid.UUID]*models.Grant), usage: make(map[store.UsageQuery]models.Usage)}
}

func (f *FakeStore) SetListings(outgoing, incoming models.Listing) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.outgoing, f.incoming = outgoing, incoming
}

func (f *FakeStore) SetUsage(q store.UsageQuery, usage models.Usage) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.usage[q] = usage
}

func (f *FakeStore) Find(_ context.Context, id uuid.UUID) (*models.Grant, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.grants[id], nil
}

func (f *FakeStore) exists(g *models.Grant) bool {
	want := g.Record()
	for _, grant := range f.grants {
		r := grant.Record()
		if want.SourceProjectID == r.SourceProjectID && want.SourceFolderID == r.SourceFolderID && want.TargetProjectID == r.TargetProjectID {
			return true
		}
	}
	return false
}

func (f *FakeStore) Exists(_ context.Context, g *models.Grant) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.exists(g), nil
}

func (f *FakeStore) Create(_ context.Context, g *models.Grant) (*models.Grant, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.exists(g) {
		return nil, errutil.DatabaseErr("Failed to load project folder grant").WithName("Create")
	}
	r := g.Record()
	r.ID, r.CreatedAt = uuid.New(), time.Now().UTC()
	r.UpdatedAt = r.CreatedAt
	g = models.Restore(&r)
	f.grants[r.ID] = g
	return g, nil
}

func (f *FakeStore) Delete(_ context.Context, id uuid.UUID) (*models.Grant, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	g := f.grants[id]
	delete(f.grants, id)
	return g, nil
}

func (f *FakeStore) ListOutgoing(_ context.Context, projectID string) ([]models.Listing, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var result []models.Listing
	for _, g := range f.grants {
		if g.IsFrom(projectID) {
			l := f.outgoing
			l.Grant = g
			result = append(result, l)
		}
	}
	return result, nil
}

func (f *FakeStore) ListIncoming(_ context.Context, projectID string) ([]models.Listing, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var result []models.Listing
	for _, g := range f.grants {
		if g.Record().TargetProjectID == projectID {
			l := f.incoming
			l.Grant = g
			result = append(result, l)
		}
	}
	return result, nil
}

func (f *FakeStore) CountUsage(_ context.Context, query store.UsageQuery) (models.Usage, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.usage[query], nil
}
