// Package kmipservertest holds the in-memory KMIP server store and the contract every store passes.
package kmipservertest

import (
	"context"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/kms/kmipserver/models"
	"github.com/infisical/api/internal/domain/kms/kmipserver/store"
)

type FakeStore struct {
	mu      sync.Mutex
	servers map[uuid.UUID]models.Server
}

func NewFakeStore() *FakeStore { return &FakeStore{servers: map[uuid.UUID]models.Server{}} }

// Snapshot returns a function that restores the store to its current state.
func (f *FakeStore) Snapshot() func() {
	f.mu.Lock()
	defer f.mu.Unlock()
	saved := make(map[uuid.UUID]models.Server, len(f.servers))
	for id, server := range f.servers {
		saved[id] = server
	}
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.servers = saved
	}
}

func (f *FakeStore) Count() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.servers)
}

func (f *FakeStore) Create(_ context.Context, server *models.Server) (*models.Server, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, existing := range f.servers {
		if existing.OrgID == server.OrgID && existing.Name == server.Name {
			return nil, store.ErrNameTaken
		}
	}
	created := *server
	created.ID, created.TokenVersion = uuid.New(), 0
	created.CreatedAt = time.Now()
	created.UpdatedAt = created.CreatedAt
	f.servers[created.ID] = created
	return &created, nil
}

func (f *FakeStore) FindByID(_ context.Context, id uuid.UUID) (*models.Server, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	server, ok := f.servers[id]
	if !ok {
		return nil, nil //nolint:nilnil // absent row
	}
	return &server, nil
}

func (f *FakeStore) FindInOrg(ctx context.Context, orgID, id uuid.UUID) (*models.Server, error) {
	server, err := f.FindByID(ctx, id)
	if err != nil || server == nil || server.OrgID != orgID {
		return nil, err
	}
	return server, nil
}

func (f *FakeStore) ListByOrg(_ context.Context, orgID uuid.UUID) ([]*models.Server, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	servers := []*models.Server{}
	for _, server := range f.servers {
		if server.OrgID == orgID {
			servers = append(servers, &server)
		}
	}
	return servers, nil
}

func (f *FakeStore) change(id uuid.UUID, apply func(*models.Server)) (*models.Server, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	server, ok := f.servers[id]
	if !ok {
		return nil, nil //nolint:nilnil // absent row
	}
	apply(&server)
	server.UpdatedAt = time.Now()
	f.servers[id] = server
	return &server, nil
}

func (f *FakeStore) Update(_ context.Context, id uuid.UUID, changes models.Changes) (*models.Server, error) {
	return f.change(id, func(server *models.Server) {
		if changes.HostnamesOrIPs != nil {
			server.HostnamesOrIPs = changes.HostnamesOrIPs
		}
		if changes.KeyAlgorithm != nil {
			server.KeyAlgorithm = changes.KeyAlgorithm
		}
		if changes.SetTTL {
			server.TTL = changes.TTL
		}
	})
}

func (f *FakeStore) Delete(_ context.Context, id uuid.UUID) (*models.Server, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	server, ok := f.servers[id]
	if !ok {
		return nil, nil //nolint:nilnil // absent row
	}
	delete(f.servers, id)
	return &server, nil
}

func (f *FakeStore) BumpTokenVersion(_ context.Context, id uuid.UUID) (*models.Server, error) {
	return f.change(id, func(server *models.Server) { server.TokenVersion++ })
}
