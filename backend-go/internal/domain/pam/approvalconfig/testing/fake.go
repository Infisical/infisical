// Package approvalconfigtest provides an in-memory Store and the store contract.
package approvalconfigtest

import (
	"context"
	"slices"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/approvalconfig/models"
)

type FakeStore struct {
	mu      sync.Mutex
	configs []models.NotificationConfig
}

func NewFakeStore() *FakeStore { return &FakeStore{} }

// Add stores a config as the TS backend once wrote it.
func (f *FakeStore) Add(folderID, integrationID uuid.UUID, channels []models.NotificationChannel, events []models.NotificationEvent) uuid.UUID {
	f.mu.Lock()
	defer f.mu.Unlock()
	c := models.NotificationConfig{
		ID: uuid.New(), FolderID: folderID, WorkflowIntegrationID: integrationID, Channels: channels, Events: events,
		CreatedAt: time.Now().Add(time.Duration(len(f.configs)) * time.Millisecond),
	}
	f.configs = append(f.configs, c)
	return c.ID
}

func (f *FakeStore) ListByFolder(_ context.Context, folderID uuid.UUID) ([]models.NotificationConfig, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := []models.NotificationConfig{}
	for _, c := range f.configs {
		if c.FolderID == folderID {
			out = append(out, c)
		}
	}
	slices.SortFunc(out, func(a, b models.NotificationConfig) int { return a.CreatedAt.Compare(b.CreatedAt) })
	return out, nil
}

func (f *FakeStore) DeleteByIDs(_ context.Context, ids []uuid.UUID) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.configs = slices.DeleteFunc(f.configs, func(c models.NotificationConfig) bool { return slices.Contains(ids, c.ID) })
	return nil
}
