// Package esttest holds the in-memory EST store and the contract every store must satisfy.
package esttest

import (
	"context"
	"sync"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/est/models"
)

type FakeStore struct {
	mu        sync.Mutex
	profiles  map[uuid.UUID]models.Profile
	bindings  map[[2]uuid.UUID]models.ApplicationBinding
	templates map[uuid.UUID]models.Template
}

func NewFakeStore() *FakeStore {
	return &FakeStore{
		profiles:  map[uuid.UUID]models.Profile{},
		bindings:  map[[2]uuid.UUID]models.ApplicationBinding{},
		templates: map[uuid.UUID]models.Template{},
	}
}

func (f *FakeStore) PutProfile(p models.Profile) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.profiles[p.ID] = p
}

func (f *FakeStore) PutBinding(applicationID, profileID uuid.UUID, b models.ApplicationBinding) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.bindings[[2]uuid.UUID{applicationID, profileID}] = b
}

func (f *FakeStore) PutTemplate(t models.Template) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.templates[t.ID] = t
}

func (f *FakeStore) FindProfile(_ context.Context, id uuid.UUID) (*models.Profile, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	p, ok := f.profiles[id]
	if !ok {
		return nil, nil
	}
	return &p, nil
}

func (f *FakeStore) FindApplicationBinding(_ context.Context, applicationID, profileID uuid.UUID) (*models.ApplicationBinding, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	b, ok := f.bindings[[2]uuid.UUID{applicationID, profileID}]
	if !ok {
		return nil, nil
	}
	return &b, nil
}

func (f *FakeStore) FindTemplate(_ context.Context, id uuid.UUID) (*models.Template, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	t, ok := f.templates[id]
	if !ok {
		return nil, nil
	}
	return &t, nil
}
