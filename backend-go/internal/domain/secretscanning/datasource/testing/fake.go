// Package datasourcetest holds the in-memory data source store and the store contract.
package datasourcetest

import (
	"context"
	"encoding/json"
	"sort"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretscanning/datasource/models"
	"github.com/infisical/api/internal/domain/secretscanning/datasource/store"
)

type fakeFinding struct {
	resourceID uuid.UUID
	status     string
	locatedIn  []uuid.UUID
}

type FakeStore struct {
	mu          sync.Mutex
	connections map[uuid.UUID]models.Connection
	dataSources []models.DataSource
	resources   map[uuid.UUID]uuid.UUID
	scans       []models.Scan
	findings    []fakeFinding
}

func NewFakeStore() *FakeStore {
	return &FakeStore{connections: map[uuid.UUID]models.Connection{}, resources: map[uuid.UUID]uuid.UUID{}}
}

var (
	_ store.Store = (*FakeStore)(nil)
	_ Seeder      = (*FakeStore)(nil)
)

func (f *FakeStore) ListByProjectID(_ context.Context, projectID string) ([]models.DataSource, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := []models.DataSource{}
	for _, ds := range f.dataSources {
		if ds.ProjectID != projectID || ds.ConnectionID == nil {
			continue
		}
		conn := f.connections[*ds.ConnectionID]
		ds.Connection = &conn
		out = append(out, ds)
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].CreatedAt.Before(out[j].CreatedAt) })
	return out, nil
}

func (f *FakeStore) ListScans(_ context.Context, ids []uuid.UUID) ([]models.Scan, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := []models.Scan{}
	for _, s := range f.scans {
		if contains(ids, s.DataSourceID) {
			out = append(out, s)
		}
	}
	return out, nil
}

func (f *FakeStore) CountResources(_ context.Context, ids []uuid.UUID) (map[uuid.UUID]int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := map[uuid.UUID]int{}
	for _, ds := range f.resources {
		if contains(ids, ds) {
			out[ds]++
		}
	}
	return out, nil
}

func (f *FakeStore) CountUnresolvedFindings(_ context.Context, ids []uuid.UUID) (map[uuid.UUID]int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := map[uuid.UUID]int{}
	for _, fd := range f.findings {
		if fd.status != "unresolved" {
			continue
		}
		located := fd.locatedIn
		if len(located) == 0 {
			located = []uuid.UUID{fd.resourceID}
		}
		seen := map[uuid.UUID]bool{}
		for _, r := range located {
			ds := f.resources[r]
			if contains(ids, ds) && !seen[ds] {
				seen[ds] = true
				out[ds]++
			}
		}
	}
	return out, nil
}

func (f *FakeStore) Connection(_ context.Context, _ string, app, name string) (uuid.UUID, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	id := uuid.New()
	f.connections[id] = models.Connection{ID: id, App: app, Name: name}
	return id, nil
}

func (f *FakeStore) DataSource(_ context.Context, s DataSourceSeed) (uuid.UUID, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	now := time.Now()
	ds := models.DataSource{ID: uuid.New(), Name: s.Name, Type: s.Type, Config: json.RawMessage(s.Config), ConnectionID: s.ConnectionID,
		ProjectID: s.ProjectID, CreatedAt: now, UpdatedAt: now, IsHistoricalScanEnabled: true, IsScanNewCommitsEnabled: true, IsDiscoveryEnabled: true}
	auto := true
	ds.IsAutoScanEnabled = &auto
	f.dataSources = append(f.dataSources, ds)
	return ds.ID, nil
}

func (f *FakeStore) Resource(_ context.Context, dataSourceID uuid.UUID, _ string) (uuid.UUID, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	id := uuid.New()
	f.resources[id] = dataSourceID
	return id, nil
}

func (f *FakeStore) Scan(_ context.Context, s ScanSeed) (uuid.UUID, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.scans = append(f.scans, models.Scan{DataSourceID: f.resources[s.ResourceID], Status: s.Status, StatusMessage: s.StatusMessage,
		CreatedAt: s.CreatedAt, StartedAt: s.StartedAt})
	return uuid.New(), nil
}

func (f *FakeStore) Finding(_ context.Context, s FindingSeed) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.findings = append(f.findings, fakeFinding{resourceID: s.ResourceID, status: s.Status, locatedIn: s.LocatedIn})
	return nil
}

func contains(ids []uuid.UUID, id uuid.UUID) bool {
	for _, x := range ids {
		if x == id {
			return true
		}
	}
	return false
}
