// Package datasourcetest holds the in-memory data source store and the store contract.
package datasourcetest

import (
	"context"
	"encoding/json"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretscanning/datasource/models"
	"github.com/infisical/api/internal/domain/secretscanning/datasource/store"
)

type fakeFinding struct {
	id         uuid.UUID
	resourceID uuid.UUID
	scanID     uuid.UUID
	status     string
	locatedIn  []uuid.UUID
}

type FakeStore struct {
	mu          sync.Mutex
	connections map[uuid.UUID]models.Connection
	dataSources []models.DataSource
	resources   []models.Resource
	scans       []models.ScanRecord
	findings    []fakeFinding
}

func NewFakeStore() *FakeStore {
	return &FakeStore{connections: map[uuid.UUID]models.Connection{}}
}

var (
	_ store.Store = (*FakeStore)(nil)
	_ Seeder      = (*FakeStore)(nil)
)

func (f *FakeStore) connected(ds models.DataSource) (models.DataSource, bool) {
	if ds.ConnectionID == nil {
		return ds, false
	}
	conn := f.connections[*ds.ConnectionID]
	ds.Connection = &conn
	return ds, true
}

func (f *FakeStore) ListByProjectID(_ context.Context, projectID string, typ models.Type) ([]models.DataSource, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := []models.DataSource{}
	for _, ds := range f.dataSources {
		if ds.ProjectID != projectID || (typ != "" && ds.Type != typ) {
			continue
		}
		if ds, ok := f.connected(ds); ok {
			out = append(out, ds)
		}
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].CreatedAt.Before(out[j].CreatedAt) })
	return out, nil
}

func (f *FakeStore) find(match func(models.DataSource) bool) *models.DataSource {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, ds := range f.dataSources {
		if !match(ds) {
			continue
		}
		if ds, ok := f.connected(ds); ok {
			return &ds
		}
	}
	return nil
}

func (f *FakeStore) FindByID(_ context.Context, id uuid.UUID) (*models.DataSource, error) {
	return f.find(func(ds models.DataSource) bool { return ds.ID == id }), nil
}

func (f *FakeStore) FindByName(_ context.Context, projectID, name string) (*models.DataSource, error) {
	return f.find(func(ds models.DataSource) bool { return ds.ProjectID == projectID && ds.Name == name }), nil
}

func (f *FakeStore) dataSourceOf(resourceID uuid.UUID) uuid.UUID {
	for _, r := range f.resources {
		if r.ID == resourceID {
			return r.DataSourceID
		}
	}
	return uuid.Nil
}

func (f *FakeStore) ListScans(_ context.Context, ids []uuid.UUID) ([]models.Scan, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := []models.Scan{}
	for _, s := range f.scans {
		if ds := f.dataSourceOf(s.ResourceID); slices.Contains(ids, ds) {
			out = append(out, models.Scan{DataSourceID: ds, Status: s.Status, StatusMessage: s.StatusMessage, CreatedAt: s.CreatedAt, StartedAt: s.StartedAt})
		}
	}
	return out, nil
}

func (f *FakeStore) CountResources(_ context.Context, ids []uuid.UUID) (map[uuid.UUID]int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := map[uuid.UUID]int{}
	for _, r := range f.resources {
		if slices.Contains(ids, r.DataSourceID) {
			out[r.DataSourceID]++
		}
	}
	return out, nil
}

// locatedIn is where a finding was found: its locations, or the resource it names when it has none.
func (fd fakeFinding) located() []uuid.UUID {
	if len(fd.locatedIn) == 0 {
		return []uuid.UUID{fd.resourceID}
	}
	return fd.locatedIn
}

func (f *FakeStore) CountUnresolvedFindings(_ context.Context, ids []uuid.UUID) (map[uuid.UUID]int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := map[uuid.UUID]int{}
	for _, fd := range f.findings {
		if fd.status != "unresolved" {
			continue
		}
		seen := map[uuid.UUID]bool{}
		for _, r := range fd.located() {
			ds := f.dataSourceOf(r)
			if slices.Contains(ids, ds) && !seen[ds] {
				seen[ds] = true
				out[ds]++
			}
		}
	}
	return out, nil
}

func (f *FakeStore) ListResources(_ context.Context, dataSourceID uuid.UUID) ([]models.Resource, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := []models.Resource{}
	for _, r := range f.resources {
		if r.DataSourceID == dataSourceID {
			out = append(out, r)
		}
	}
	return out, nil
}

func (f *FakeStore) summarize(r models.Resource) models.ResourceSummary {
	s := models.ResourceSummary{Resource: r}
	var last *models.ScanRecord
	for i := range f.scans {
		scan := &f.scans[i]
		if scan.ResourceID != r.ID {
			continue
		}
		if last == nil || scan.CreatedAt.After(last.CreatedAt) {
			last = scan
		}
		if scan.StartedAt != nil && (s.LastScannedAt == nil || scan.StartedAt.After(*s.LastScannedAt)) {
			s.LastScannedAt = scan.StartedAt
		}
	}
	if last != nil {
		status := last.Status
		s.LastScanStatus, s.LastScanStatusMessage = &status, last.StatusMessage
	}
	for _, fd := range f.findings {
		if fd.status == "unresolved" && slices.Contains(fd.located(), r.ID) {
			s.UnresolvedFindings++
		}
	}
	return s
}

func (f *FakeStore) ListResourceSummaries(_ context.Context, dataSourceID uuid.UUID, filter models.ResourceFilter) ([]models.ResourceSummary, int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	all := []models.ResourceSummary{}
	for _, r := range f.resources {
		if r.DataSourceID == dataSourceID && strings.Contains(strings.ToLower(r.Name), strings.ToLower(filter.Search)) {
			all = append(all, f.summarize(r))
		}
	}
	sort.SliceStable(all, func(i, j int) bool { return resourceLess(all[i], all[j], filter) })
	total := len(all)
	start := min(filter.Offset, total)
	end := min(start+filter.Limit, total)
	return all[start:end], total, nil
}

func resourceLess(a, b models.ResourceSummary, filter models.ResourceFilter) bool {
	cmp := 0
	switch filter.OrderBy {
	case models.ResourceOrderByStatus:
		cmp = a.StatusRank() - b.StatusRank()
		if cmp == 0 {
			cmp = b.UnresolvedFindings - a.UnresolvedFindings
		}
	case models.ResourceOrderByLastScanned:
		switch {
		case a.LastScannedAt == nil && b.LastScannedAt == nil:
		case a.LastScannedAt == nil:
			return false
		case b.LastScannedAt == nil:
			return true
		default:
			cmp = a.LastScannedAt.Compare(*b.LastScannedAt)
		}
	default:
		cmp = strings.Compare(strings.ToLower(a.Name), strings.ToLower(b.Name))
	}
	if cmp == 0 {
		cmp = strings.Compare(a.ID.String(), b.ID.String())
	}
	if filter.Descending {
		return cmp > 0
	}
	return cmp < 0
}

func (f *FakeStore) ListScanRecords(_ context.Context, dataSourceID uuid.UUID) ([]models.ScanRecord, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := []models.ScanRecord{}
	for _, s := range f.scans {
		if f.dataSourceOf(s.ResourceID) == dataSourceID {
			out = append(out, s)
		}
	}
	return out, nil
}

func (f *FakeStore) ListScansWithFindings(_ context.Context, dataSourceID uuid.UUID) ([]models.ScanWithFindings, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := []models.ScanWithFindings{}
	for _, s := range f.scans {
		if f.dataSourceOf(s.ResourceID) != dataSourceID {
			continue
		}
		row := models.ScanWithFindings{ScanRecord: s}
		for _, r := range f.resources {
			if r.ID == s.ResourceID {
				row.ResourceName = r.Name
			}
		}
		for _, fd := range f.findings {
			if fd.scanID != s.ID || len(fd.locatedIn) == 0 {
				continue
			}
			if fd.status == "unresolved" {
				row.UnresolvedFindings++
			} else {
				row.ResolvedFindings++
			}
		}
		out = append(out, row)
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
		ProjectID: s.ProjectID, CreatedAt: now, UpdatedAt: now, IsHistoricalScanEnabled: true, IsScanNewCommitsEnabled: true, IsDiscoveryEnabled: true,
		HasCredentials: s.HasCredentials}
	auto := true
	ds.IsAutoScanEnabled = &auto
	f.dataSources = append(f.dataSources, ds)
	return ds.ID, nil
}

func (f *FakeStore) Resource(_ context.Context, dataSourceID uuid.UUID, name string) (uuid.UUID, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	now := time.Now()
	r := models.Resource{ID: uuid.New(), ExternalID: name, Name: name, DataSourceID: dataSourceID, CreatedAt: now, UpdatedAt: now}
	f.resources = append(f.resources, r)
	return r.ID, nil
}

func (f *FakeStore) Scan(_ context.Context, s ScanSeed) (uuid.UUID, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	scan := models.ScanRecord{ID: uuid.New(), Status: s.Status, StatusMessage: s.StatusMessage, Type: "full-scan", ResourceID: s.ResourceID,
		CreatedAt: s.CreatedAt, StartedAt: s.StartedAt}
	f.scans = append(f.scans, scan)
	return scan.ID, nil
}

func (f *FakeStore) Finding(_ context.Context, s FindingSeed) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.findings = append(f.findings, fakeFinding{id: uuid.New(), resourceID: s.ResourceID, scanID: s.ScanID, status: s.Status, locatedIn: s.LocatedIn})
	return nil
}

// Snapshot captures the store's state for pgtx.NewInMemoryRunner.
func (f *FakeStore) Snapshot() func() {
	f.mu.Lock()
	defer f.mu.Unlock()
	dataSources, resources, scans := slices.Clone(f.dataSources), slices.Clone(f.resources), slices.Clone(f.scans)
	findings := make([]fakeFinding, len(f.findings))
	for i, fd := range f.findings {
		fd.locatedIn = slices.Clone(fd.locatedIn)
		findings[i] = fd
	}
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.dataSources, f.resources, f.scans, f.findings = dataSources, resources, scans, findings
	}
}

func (f *FakeStore) FindResource(_ context.Context, dataSourceID, resourceID uuid.UUID) (*models.Resource, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, r := range f.resources {
		if r.ID == resourceID && r.DataSourceID == dataSourceID {
			return &r, nil
		}
	}
	return nil, nil
}

func (f *FakeStore) DetachFindings(_ context.Context, _ string, scope models.DetachScope, limit int) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	resourceIDs := scope.ResourceIDs
	if scope.DataSourceID != nil {
		resourceIDs = nil
		for _, r := range f.resources {
			if r.DataSourceID == *scope.DataSourceID {
				resourceIDs = append(resourceIDs, r.ID)
			}
		}
	}
	detached := 0
	kept := f.findings[:0:0]
	for _, fd := range f.findings {
		touched := slices.Contains(resourceIDs, fd.resourceID) || slices.ContainsFunc(fd.locatedIn, func(id uuid.UUID) bool { return slices.Contains(resourceIDs, id) })
		if !touched || (limit > 0 && detached == limit) {
			kept = append(kept, fd)
			continue
		}
		detached++
		fd.locatedIn = slices.DeleteFunc(slices.Clone(fd.locatedIn), func(id uuid.UUID) bool { return slices.Contains(resourceIDs, id) })
		if len(fd.locatedIn) == 0 {
			continue
		}
		if slices.Contains(resourceIDs, fd.resourceID) {
			fd.resourceID = fd.locatedIn[0]
		}
		kept = append(kept, fd)
	}
	f.findings = kept
	return detached, nil
}

// deleteResources applies the cascade from resources to their scans and to the findings that still name them.
func (f *FakeStore) deleteResources(gone func(models.Resource) bool) {
	var ids []uuid.UUID
	f.resources = slices.DeleteFunc(f.resources, func(r models.Resource) bool {
		if gone(r) {
			ids = append(ids, r.ID)
			return true
		}
		return false
	})
	f.scans = slices.DeleteFunc(f.scans, func(s models.ScanRecord) bool { return slices.Contains(ids, s.ResourceID) })
	f.findings = slices.DeleteFunc(f.findings, func(fd fakeFinding) bool { return slices.Contains(ids, fd.resourceID) })
	for i := range f.findings {
		f.findings[i].locatedIn = slices.DeleteFunc(f.findings[i].locatedIn, func(id uuid.UUID) bool { return slices.Contains(ids, id) })
	}
}

func (f *FakeStore) DeleteDataSource(_ context.Context, id uuid.UUID) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.dataSources = slices.DeleteFunc(f.dataSources, func(ds models.DataSource) bool { return ds.ID == id })
	f.deleteResources(func(r models.Resource) bool { return r.DataSourceID == id })
	return nil
}

func (f *FakeStore) DeleteResource(_ context.Context, id uuid.UUID) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.deleteResources(func(r models.Resource) bool { return r.ID == id })
	return nil
}
