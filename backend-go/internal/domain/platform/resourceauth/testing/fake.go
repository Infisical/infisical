// Package resourceauthtest provides the in-memory stores and the contract every store must pass.
package resourceauthtest

import (
	"context"
	"maps"
	"sync"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/resourceauth/models"
	"github.com/infisical/api/internal/domain/platform/resourceauth/store"
)

// FakeStore is both store.Bindings and store.EnrollmentTokens, in memory.
type FakeStore struct {
	mu       sync.Mutex
	bindings map[models.ResourceRef]models.Binding
	tokens   map[string]models.EnrollmentTokenRecord
}

var (
	_ store.Bindings         = (*FakeStore)(nil)
	_ store.EnrollmentTokens = (*FakeStore)(nil)
)

func NewFakeStore() *FakeStore {
	return &FakeStore{bindings: map[models.ResourceRef]models.Binding{}, tokens: map[string]models.EnrollmentTokenRecord{}}
}

// AddBinding binds a new resource of the given type to a method.
func (f *FakeStore) AddBinding(resourceType models.ResourceType, method models.MethodType) models.Binding {
	f.mu.Lock()
	defer f.mu.Unlock()
	binding := models.Binding{
		ID: uuid.NewString(), Method: method,
		Resource: models.ResourceRef{Type: resourceType, ID: uuid.NewString()},
	}
	f.bindings[binding.Resource] = binding
	return binding
}

// Snapshot captures the tokens and returns a function that puts them back (pgtx.NewInMemoryRunner).
func (f *FakeStore) Snapshot() (restore func()) {
	f.mu.Lock()
	defer f.mu.Unlock()
	saved := maps.Clone(f.tokens)
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.tokens = saved
	}
}

// Tokens returns every stored token record.
func (f *FakeStore) Tokens() []models.EnrollmentTokenRecord {
	f.mu.Lock()
	defer f.mu.Unlock()
	records := make([]models.EnrollmentTokenRecord, 0, len(f.tokens))
	for id := range f.tokens {
		records = append(records, f.tokens[id])
	}
	return records
}

func (f *FakeStore) FindByResource(_ context.Context, resource models.ResourceRef) (*models.Binding, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if binding, ok := f.bindings[resource]; ok {
		return &binding, nil
	}
	return nil, nil //nolint:nilnil // see store.Bindings
}

func (f *FakeStore) FindByHash(_ context.Context, tokenHash string) (*models.EnrollmentToken, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for id := range f.tokens {
		if rec := f.tokens[id]; rec.TokenHash == tokenHash {
			return models.RestoreEnrollmentToken(&rec), nil
		}
	}
	return nil, nil //nolint:nilnil // see store.EnrollmentTokens
}

func (f *FakeStore) HasPending(_ context.Context, bindingID string) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for id := range f.tokens {
		if f.tokens[id].BindingID == bindingID {
			return true, nil
		}
	}
	return false, nil
}

func (f *FakeStore) Insert(_ context.Context, token *models.EnrollmentToken) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.tokens[token.ID()] = token.Record()
	return nil
}

func (f *FakeStore) DeleteByID(_ context.Context, id string) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	_, ok := f.tokens[id]
	delete(f.tokens, id)
	return ok, nil
}

func (f *FakeStore) DeleteForBinding(_ context.Context, bindingID string) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	deleted := 0
	for id := range f.tokens {
		if f.tokens[id].BindingID == bindingID {
			delete(f.tokens, id)
			deleted++
		}
	}
	return deleted, nil
}
