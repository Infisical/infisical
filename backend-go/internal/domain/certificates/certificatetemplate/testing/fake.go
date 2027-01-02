// Package certificatetemplatetest holds the in-memory store and the store contract.
package certificatetemplatetest

import (
	"context"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certificatetemplate/models"
)

// CA is a certificate authority the fake joins templates to. Internal CAs carry a friendly name.
type CA struct {
	ID           string
	ProjectID    string
	Name         string
	FriendlyName *string
}

type FakeStore struct {
	mu        sync.Mutex
	cas       map[string]CA
	templates map[string]models.Record
	order     []string
}

func NewFakeStore() *FakeStore {
	return &FakeStore{cas: map[string]CA{}, templates: map[string]models.Record{}}
}

func (f *FakeStore) AddCA(ca CA) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.cas[ca.ID] = ca
}

// Snapshot lets pgtx.NewInMemoryRunner undo a failed unit of work.
func (f *FakeStore) Snapshot() func() {
	f.mu.Lock()
	defer f.mu.Unlock()
	templates := make(map[string]models.Record, len(f.templates))
	for k, v := range f.templates {
		templates[k] = v
	}
	order := append([]string(nil), f.order...)
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.templates, f.order = templates, order
	}
}

func bare(r models.Record) *models.Template {
	r.ProjectID, r.CAName = "", ""
	return models.RestoreTemplate(r)
}

func (f *FakeStore) FindByID(_ context.Context, id string) (*models.Template, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r, ok := f.templates[id]
	if !ok {
		return nil, nil
	}
	ca := f.cas[r.CAID]
	if ca.FriendlyName == nil {
		return nil, nil
	}
	r.ProjectID, r.CAName = ca.ProjectID, *ca.FriendlyName
	return models.RestoreTemplate(r), nil
}

func (f *FakeStore) FindByName(_ context.Context, projectID, name string) (*models.Template, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, id := range f.order {
		r := f.templates[id]
		ca := f.cas[r.CAID]
		if r.Name == name && ca.ProjectID == projectID {
			r.ProjectID, r.CAName = ca.ProjectID, ca.Name
			return models.RestoreTemplate(r), nil
		}
	}
	return nil, nil
}

func (f *FakeStore) List(_ context.Context, projectID string, limit, offset int) ([]models.Template, int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var all []models.Template
	for _, id := range f.order {
		r := f.templates[id]
		ca := f.cas[r.CAID]
		if ca.ProjectID != projectID {
			continue
		}
		r.ProjectID, r.CAName = ca.ProjectID, ca.Name
		all = append(all, *models.RestoreTemplate(r))
	}
	if len(all) == 0 {
		return nil, 0, nil
	}
	page := all
	if offset > 0 {
		if offset >= len(page) {
			return nil, 0, nil
		}
		page = page[offset:]
	}
	if limit > 0 && limit < len(page) {
		page = page[:limit]
	}
	return page, len(all), nil
}

func (f *FakeStore) Create(_ context.Context, t *models.Template) (*models.Template, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r := t.Record()
	now := time.Now().UTC()
	r.ID, r.CreatedAt, r.UpdatedAt = uuid.NewString(), now, now
	f.templates[r.ID] = r
	f.order = append(f.order, r.ID)
	return bare(r), nil
}

func (f *FakeStore) Update(_ context.Context, t *models.Template) (*models.Template, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r := t.Record()
	current, ok := f.templates[r.ID]
	if !ok {
		return nil, nil
	}
	r.CreatedAt, r.UpdatedAt = current.CreatedAt, time.Now().UTC()
	f.templates[r.ID] = r
	return bare(r), nil
}

func (f *FakeStore) Delete(_ context.Context, id string) (*models.Template, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r, ok := f.templates[id]
	if !ok {
		return nil, nil
	}
	delete(f.templates, id)
	for i, v := range f.order {
		if v == id {
			f.order = append(f.order[:i], f.order[i+1:]...)
			break
		}
	}
	return bare(r), nil
}
