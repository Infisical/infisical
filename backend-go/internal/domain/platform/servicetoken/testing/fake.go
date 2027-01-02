// Package servicetokentest has the in-memory store and the store contract.
package servicetokentest

import (
	"context"
	"sync"

	"github.com/infisical/api/internal/domain/platform/servicetoken/models"
)

type FakeStore struct {
	mu     sync.Mutex
	tokens map[string]models.Record
}

func NewFakeStore() *FakeStore { return &FakeStore{tokens: map[string]models.Record{}} }

func (f *FakeStore) FindByID(_ context.Context, id string) (*models.Token, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	record, ok := f.tokens[id]
	if !ok {
		return nil, nil //nolint:nilnil // a missing row is not an error
	}
	return models.Restore(record), nil
}

func (f *FakeStore) Insert(_ context.Context, token *models.Token) (*models.Token, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.tokens[token.ID()] = token.Record()
	return models.Restore(token.Record()), nil
}

func (f *FakeStore) DeleteByID(_ context.Context, id string) (*models.Token, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	record, ok := f.tokens[id]
	if !ok {
		return nil, nil //nolint:nilnil // a missing row is not an error
	}
	delete(f.tokens, id)
	return models.Restore(record), nil
}

func (f *FakeStore) CountByProjectOnPrimary(_ context.Context, projectID string) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	count := 0
	for _, record := range f.tokens {
		if record.ProjectID == projectID {
			count++
		}
	}
	return count, nil
}
