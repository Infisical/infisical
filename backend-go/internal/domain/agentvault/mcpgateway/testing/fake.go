// Package mcpgatewaytest holds an in-memory MCP gateway store and the contract every store must meet.
package mcpgatewaytest

import (
	"context"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/agentvault/mcpgateway/models"
	"github.com/infisical/api/internal/domain/agentvault/mcpgateway/store"
	proxymodels "github.com/infisical/api/internal/domain/agentvault/proxy/models"
	proxystore "github.com/infisical/api/internal/domain/agentvault/proxy/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// FakeStore is an in-memory store.Store. ProjectOrgs maps a project to its organization, which the Postgres store
// reads from projects; a project's name is its ID.
type FakeStore struct {
	mu          sync.Mutex
	rows        map[uuid.UUID]models.Record
	ProjectOrgs map[string]string
}

func NewFakeStore() *FakeStore {
	return &FakeStore{rows: map[uuid.UUID]models.Record{}, ProjectOrgs: map[string]string{}}
}

// Snapshot copies the rows and returns a func that puts them back, for pgtx.NewInMemoryRunner.
func (f *FakeStore) Snapshot() (restore func()) {
	f.mu.Lock()
	defer f.mu.Unlock()
	saved := make(map[uuid.UUID]models.Record, len(f.rows))
	for k, v := range f.rows {
		saved[k] = v
	}
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.rows = saved
	}
}

// Len counts stored gateways, for tests asserting a refused write left nothing behind.
func (f *FakeStore) Len() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.rows)
}

// Get returns the stored row, for tests asserting what a write left behind.
func (f *FakeStore) Get(id uuid.UUID) (models.Record, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.rows[id]
	return rec, ok
}

func (f *FakeStore) nameTaken(rec models.Record) bool {
	for _, r := range f.rows {
		if r.ID != rec.ID && r.ProjectID == rec.ProjectID && r.Name == rec.Name {
			return true
		}
	}
	return false
}

func (f *FakeStore) insert(rec models.Record) *models.Gateway {
	rec.ID = uuid.New()
	rec.OrgID = f.ProjectOrgs[rec.ProjectID]
	rec.CreatedAt = time.Now()
	rec.UpdatedAt = rec.CreatedAt
	f.rows[rec.ID] = rec
	return models.RestoreGateway(rec)
}

func (f *FakeStore) Create(_ context.Context, gateway *models.Gateway) (*models.Gateway, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec := gateway.Record()
	if f.nameTaken(rec) {
		return nil, store.ErrNameTaken
	}
	return f.insert(rec), nil
}

func (f *FakeStore) FindInProject(_ context.Context, id uuid.UUID, projectID string, _ pgtx.ReadFrom) (*models.Gateway, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.rows[id]
	if !ok || rec.ProjectID != projectID {
		return nil, nil //nolint:nilnil // absent row, see store.Store
	}
	return models.RestoreGateway(rec), nil
}

func (f *FakeStore) FindByName(_ context.Context, projectID, name string) (*models.Gateway, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, rec := range f.rows {
		if rec.ProjectID == projectID && rec.Name == name {
			return models.RestoreGateway(rec), nil
		}
	}
	return nil, nil //nolint:nilnil // absent row, see store.Store
}

func (f *FakeStore) FindProjectUsingPublicURL(_ context.Context, orgID, publicURL string, excludeID *uuid.UUID) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, rec := range f.rows {
		if rec.PublicURL != nil && *rec.PublicURL == publicURL && f.ProjectOrgs[rec.ProjectID] == orgID && (excludeID == nil || *excludeID != rec.ID) {
			return rec.ProjectID, nil
		}
	}
	return "", nil
}

func (f *FakeStore) CountByProject(_ context.Context, projectID string) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, rec := range f.rows {
		if rec.ProjectID == projectID && rec.Hosting == proxymodels.HostingSelfHosted {
			n++
		}
	}
	return n, nil
}

func (f *FakeStore) List(_ context.Context, filter store.ListFilter) ([]*models.Gateway, int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	term := strings.ToLower(filter.Search)
	var matched []models.Record
	for _, rec := range f.rows {
		if rec.ProjectID != filter.ProjectID || (filter.ExcludeManaged && rec.Hosting == proxymodels.HostingManaged) {
			continue
		}
		description := ""
		if rec.Description != nil {
			description = strings.ToLower(*rec.Description)
		}
		if term != "" && !strings.Contains(strings.ToLower(rec.Name), term) && !strings.Contains(description, term) {
			continue
		}
		matched = append(matched, rec)
	}
	sort.Slice(matched, func(i, j int) bool {
		a, b := matched[i], matched[j]
		if (a.Hosting == proxymodels.HostingManaged) != (b.Hosting == proxymodels.HostingManaged) {
			return a.Hosting == proxymodels.HostingManaged
		}
		var less, equal bool
		if filter.OrderBy == proxystore.OrderByName {
			less, equal = a.Name < b.Name, a.Name == b.Name
		} else {
			less, equal = a.CreatedAt.Before(b.CreatedAt), a.CreatedAt.Equal(b.CreatedAt)
		}
		if equal {
			return a.Name < b.Name
		}
		return less != filter.Descending
	})
	total := len(matched)
	start := min(filter.Offset, total)
	end := min(start+filter.Limit, total)
	out := make([]*models.Gateway, 0, end-start)
	for _, rec := range matched[start:end] {
		out = append(out, models.RestoreGateway(rec))
	}
	return out, total, nil
}

func (f *FakeStore) EnsureManaged(_ context.Context, projectID string) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, rec := range f.rows {
		if rec.ProjectID == projectID && rec.Hosting == proxymodels.HostingManaged {
			return false, nil
		}
	}
	f.insert(models.Record{
		ProjectID: projectID, Hosting: proxymodels.HostingManaged, Name: models.ManagedName, Enabled: true, PollInterval: 60,
	})
	return true, nil
}

func (f *FakeStore) Save(_ context.Context, gateway *models.Gateway) (*models.Gateway, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec := gateway.Record()
	current, ok := f.rows[rec.ID]
	if !ok {
		return nil, nil //nolint:nilnil // absent row, see store.Store
	}
	if f.nameTaken(rec) {
		return nil, store.ErrNameTaken
	}
	rec.OrgID, rec.CreatedAt, rec.UpdatedAt = current.OrgID, current.CreatedAt, time.Now()
	f.rows[rec.ID] = rec
	return models.RestoreGateway(rec), nil
}

func (f *FakeStore) LockForUpdate(_ context.Context, id uuid.UUID) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	_, ok := f.rows[id]
	return ok, nil
}

func (f *FakeStore) Delete(_ context.Context, id uuid.UUID) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.rows, id)
	return nil
}

func (f *FakeStore) LockProjectForCreate(context.Context, string) error { return nil }

func (f *FakeStore) LockOrgPublicURLs(context.Context, string) error { return nil }

// FakeAppSessions counts the live app sessions signed in through each gateway.
type FakeAppSessions struct {
	mu     sync.Mutex
	Active map[uuid.UUID]int
}

func NewFakeAppSessions() *FakeAppSessions { return &FakeAppSessions{Active: map[uuid.UUID]int{}} }

func (f *FakeAppSessions) RevokeActiveByMcpGateway(_ context.Context, gatewayID uuid.UUID, _ time.Time) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := f.Active[gatewayID]
	delete(f.Active, gatewayID)
	return n, nil
}

// Snapshot copies the counts and returns a func that puts them back, for pgtx.NewInMemoryRunner.
func (f *FakeAppSessions) Snapshot() (restore func()) {
	f.mu.Lock()
	defer f.mu.Unlock()
	saved := make(map[uuid.UUID]int, len(f.Active))
	for k, v := range f.Active {
		saved[k] = v
	}
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.Active = saved
	}
}
