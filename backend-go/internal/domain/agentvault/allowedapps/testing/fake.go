// Package allowedappstest holds the in-memory allowed-apps store and the contract every Store must pass.
package allowedappstest

import (
	"context"
	"sort"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/agentvault/allowedapps/models"
	"github.com/infisical/api/internal/domain/agentvault/allowedapps/store"
)

type fakeSession struct {
	id        string
	projectID string
	clientID  string
	revokedAt *time.Time
}

// FakeStore is an in-memory Store.
type FakeStore struct {
	mu       sync.Mutex
	configs  map[string]*models.Config
	sessions []fakeSession
	Calls    []string
}

var _ store.Store = (*FakeStore)(nil)

func NewFakeStore() *FakeStore { return &FakeStore{configs: map[string]*models.Config{}} }

func (f *FakeStore) Project(TB) string { return uuid.NewString() }

func (f *FakeStore) AppSession(_ TB, projectID, clientID string) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	id := uuid.NewString()
	f.sessions = append(f.sessions, fakeSession{id: id, projectID: projectID, clientID: clientID})
	return id
}

// Revoked reports whether a session was revoked.
func (f *FakeStore) Revoked(id string) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, s := range f.sessions {
		if s.id == id {
			return s.revokedAt != nil
		}
	}
	return false
}

// Snapshot returns a function that restores the current state, for pgtx.NewInMemoryRunner.
func (f *FakeStore) Snapshot() func() {
	f.mu.Lock()
	defer f.mu.Unlock()
	configs := make(map[string]*models.Config, len(f.configs))
	for k, v := range f.configs {
		configs[k] = v
	}
	sessions := make([]fakeSession, len(f.sessions))
	copy(sessions, f.sessions)
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.configs, f.sessions = configs, sessions
	}
}

func (f *FakeStore) FindByProjectID(_ context.Context, projectID string) (*models.Config, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.configs[projectID], nil
}

func (f *FakeStore) Upsert(_ context.Context, projectID string, config *models.Config) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.Calls = append(f.Calls, "upsert")
	apps := map[string]any{}
	for k, v := range config.Apps() {
		apps[k] = v
	}
	f.configs[projectID] = models.RestoreConfig(apps, config.AllowOtherApps())
	return nil
}

func (f *FakeStore) LockProject(context.Context, string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.Calls = append(f.Calls, "lock project")
	return nil
}

func (f *FakeStore) LockMcpGatewaysForShare(context.Context, string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.Calls = append(f.Calls, "lock gateways")
	return nil
}

func (f *FakeStore) FindActiveAppClientIDs(_ context.Context, projectID string) ([]string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	seen := map[string]bool{}
	ids := []string{}
	for _, s := range f.sessions {
		if s.projectID == projectID && s.revokedAt == nil && !seen[s.clientID] {
			seen[s.clientID] = true
			ids = append(ids, s.clientID)
		}
	}
	sort.Strings(ids)
	return ids, nil
}

func (f *FakeStore) RevokeActiveByClientIDs(_ context.Context, projectID string, clientIDs []string, at time.Time) ([]string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	wanted := map[string]bool{}
	for _, id := range clientIDs {
		wanted[id] = true
	}
	revoked := []string{}
	for i := range f.sessions {
		s := &f.sessions[i]
		if s.projectID == projectID && s.revokedAt == nil && wanted[s.clientID] {
			revokedAt := at
			s.revokedAt = &revokedAt
			revoked = append(revoked, s.id)
		}
	}
	return revoked, nil
}
