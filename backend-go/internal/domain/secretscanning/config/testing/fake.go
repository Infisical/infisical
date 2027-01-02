// Package configtest holds the in-memory store and the store contract for Secret Scanning configs.
package configtest

import (
	"context"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretscanning/config/models"
)

type FakeStore struct {
	mu      sync.Mutex
	configs map[string]models.Config
}

func NewFakeStore() *FakeStore { return &FakeStore{configs: map[string]models.Config{}} }

func (f *FakeStore) FindByProjectID(_ context.Context, projectID string) (*models.Config, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	c, ok := f.configs[projectID]
	if !ok {
		return nil, nil
	}
	return &c, nil
}

func (f *FakeStore) Upsert(_ context.Context, projectID string, content *string) (*models.Config, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	now := time.Now()
	c, ok := f.configs[projectID]
	if !ok {
		c = models.Config{ID: uuid.New(), ProjectID: projectID, CreatedAt: now}
	}
	c.Content, c.UpdatedAt = content, now
	f.configs[projectID] = c
	return &c, nil
}
