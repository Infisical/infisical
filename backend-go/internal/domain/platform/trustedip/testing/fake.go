package trustediptest

import (
	"context"
	"slices"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/trustedip/models"
	"github.com/infisical/api/internal/domain/platform/trustedip/store"
	"github.com/infisical/api/internal/platform/errutil"
)

type FakeStore struct {
	mu     sync.Mutex
	rows   []models.Entry
	counts int
}

var _ store.Store = (*FakeStore)(nil)

func NewFakeStore() *FakeStore { return &FakeStore{} }

func (f *FakeStore) CountCalls() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.counts
}

func clone[T any](val *T) *T {
	if val == nil {
		return nil
	}
	out := *val
	return &out
}

func copyEntry(src *models.Entry) models.Entry {
	e := *src
	e.Active, e.Comment, e.Address.Prefix = clone(e.Active), clone(e.Comment), clone(e.Address.Prefix)
	return e
}

func (f *FakeStore) List(_ context.Context, project string) ([]models.Entry, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rows := make([]models.Entry, 0)
	for i := range f.rows {
		if f.rows[i].ProjectID == project {
			rows = append(rows, copyEntry(&f.rows[i]))
		}
	}
	return rows, nil
}

func (f *FakeStore) Count(_ context.Context, project string) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.counts++
	n := 0
	for i := range f.rows {
		if f.rows[i].ProjectID == project {
			n++
		}
	}
	return n, nil
}

func (f *FakeStore) Create(_ context.Context, project string, address models.Address, comment string, active bool) (*models.Entry, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	now := time.Now().UTC()
	entry := models.Entry{ID: uuid.New(), ProjectID: project, Address: address, Comment: &comment, Active: &active, CreatedAt: now, UpdatedAt: now}
	f.rows = append(f.rows, copyEntry(&entry))
	return &entry, nil
}

func (f *FakeStore) Update(_ context.Context, project, id string, address models.Address, comment string) (*models.Entry, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	key, err := uuid.Parse(id)
	if err != nil {
		return nil, errutil.DatabaseErr("Trusted IP database operation failed").WithName("Update").WithErr(err)
	}
	for i := range f.rows {
		row := &f.rows[i]
		if row.ID == key && row.ProjectID == project {
			address.Prefix = clone(address.Prefix)
			row.Address, row.Comment, row.UpdatedAt = address, &comment, time.Now().UTC()
			out := copyEntry(row)
			return &out, nil
		}
	}
	return nil, nil
}

func (f *FakeStore) Delete(_ context.Context, project, id string) (*models.Entry, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	key, err := uuid.Parse(id)
	if err != nil {
		return nil, errutil.DatabaseErr("Trusted IP database operation failed").WithName("Delete").WithErr(err)
	}
	for i := range f.rows {
		if f.rows[i].ID == key && f.rows[i].ProjectID == project {
			out := copyEntry(&f.rows[i])
			f.rows = slices.Delete(f.rows, i, i+1)
			return &out, nil
		}
	}
	return nil, nil
}
