// Package certrequesttest holds the in-memory certificate request store and the contract every store meets.
package certrequesttest

import (
	"context"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certrequest/models"
	"github.com/infisical/api/internal/domain/certificates/certrequest/store"
)

// FakeStore ignores permission rules: they are SQL and only the Postgres store evaluates them.
type FakeStore struct {
	mu       sync.Mutex
	requests map[uuid.UUID]models.Request
	metadata map[uuid.UUID][]models.MetadataEntry
}

func NewFakeStore() *FakeStore {
	return &FakeStore{requests: map[uuid.UUID]models.Request{}, metadata: map[uuid.UUID][]models.MetadataEntry{}}
}

func (f *FakeStore) SetMetadata(id uuid.UUID, entries []models.MetadataEntry) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.metadata[id] = entries
}

func (f *FakeStore) Create(_ context.Context, r *models.Request) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if r.CreatedAt.IsZero() {
		r.CreatedAt = time.Now().UTC()
	}
	if r.UpdatedAt.IsZero() {
		r.UpdatedAt = r.CreatedAt
	}
	id, err := uuid.NewV7()
	if err != nil {
		return err
	}
	r.ID = id
	f.requests[id] = *r
	return nil
}

func (f *FakeStore) FindByID(_ context.Context, id uuid.UUID) (*models.Request, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r, ok := f.requests[id]
	if !ok {
		return nil, nil
	}
	return &r, nil
}

func (f *FakeStore) ListMetadata(_ context.Context, id uuid.UUID) ([]models.MetadataEntry, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]models.MetadataEntry{}, f.metadata[id]...), nil
}

func (f *FakeStore) matches(r models.Request, q store.ListQuery) bool {
	if r.ProjectID != q.ProjectID {
		return false
	}
	if q.ApplicationID != nil && (r.ApplicationID == nil || *r.ApplicationID != *q.ApplicationID) {
		return false
	}
	if len(q.ProfileIDs) > 0 {
		found := false
		for _, id := range q.ProfileIDs {
			found = found || (r.ProfileID != nil && *r.ProfileID == id)
		}
		if !found {
			return false
		}
	}
	if q.Search != "" {
		needle := strings.ToLower(q.Search)
		cn := r.CommonName != nil && strings.Contains(strings.ToLower(*r.CommonName), needle)
		san := false
		for _, a := range r.AltNames {
			san = san || strings.Contains(strings.ToLower(a.Value), needle)
		}
		if !cn && !san {
			return false
		}
	}
	if q.Status != nil {
		found := false
		for _, st := range q.Status.Matching() {
			found = found || r.Status == st
		}
		if !found {
			return false
		}
	}
	if q.FromDate != nil && r.CreatedAt.Before(*q.FromDate) {
		return false
	}
	if q.ToDate != nil && r.CreatedAt.After(*q.ToDate) {
		return false
	}
	for _, m := range q.Metadata {
		found := false
		for _, e := range f.metadata[r.ID] {
			found = found || (e.Key == m.Key && (m.Value == nil || e.Value == *m.Value))
		}
		if !found {
			return false
		}
	}
	return true
}

func (f *FakeStore) filtered(q store.ListQuery) []models.Request {
	out := []models.Request{}
	for _, r := range f.requests {
		if f.matches(r, q) {
			out = append(out, r)
		}
	}
	return out
}

func (f *FakeStore) List(_ context.Context, q store.ListQuery) ([]*models.Request, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rows := f.filtered(q)
	less := func(a, b models.Request) bool {
		switch q.SortBy {
		case store.SortUpdatedAt:
			if !a.UpdatedAt.Equal(b.UpdatedAt) {
				return a.UpdatedAt.Before(b.UpdatedAt)
			}
		case store.SortStatus:
			if a.Status != b.Status {
				return a.Status < b.Status
			}
		case store.SortCommonName:
			ac, bc := "", ""
			if a.CommonName != nil {
				ac = *a.CommonName
			}
			if b.CommonName != nil {
				bc = *b.CommonName
			}
			if ac != bc {
				return ac < bc
			}
		default:
			if !a.CreatedAt.Equal(b.CreatedAt) {
				return a.CreatedAt.Before(b.CreatedAt)
			}
		}
		return a.ID.String() < b.ID.String()
	}
	sort.Slice(rows, func(i, j int) bool {
		if q.Ascending {
			return less(rows[i], rows[j])
		}
		return less(rows[j], rows[i])
	})
	out := []*models.Request{}
	for i := q.Offset; i < len(rows) && len(out) < q.Limit; i++ {
		r := rows[i]
		out = append(out, &r)
	}
	return out, nil
}

func (f *FakeStore) Count(_ context.Context, q store.ListQuery) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.filtered(q)), nil
}

func (f *FakeStore) FailIfIn(_ context.Context, id uuid.UUID, from []models.Status, message string) (*models.Request, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r, ok := f.requests[id]
	if !ok {
		return nil, nil
	}
	for _, st := range from {
		if r.Status == st {
			r.Status = models.StatusFailed
			r.PendingMessage = nil
			r.ErrorMessage = &message
			r.UpdatedAt = time.Now().UTC()
			f.requests[id] = r
			return &r, nil
		}
	}
	return nil, nil
}
