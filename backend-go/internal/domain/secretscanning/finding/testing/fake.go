// Package testing holds an in-memory finding store and the contract every store must pass.
package testing

import (
	"cmp"
	"context"
	"encoding/json"
	"slices"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretscanning/finding/models"
)

type dataSource struct {
	projectID, name, typ string
}

type resource struct {
	dataSourceID uuid.UUID
	name         string
}

// FakeStore keeps data sources, resources, scans, findings and locations in memory.
type FakeStore struct {
	mu          sync.Mutex
	dataSources map[uuid.UUID]dataSource
	resources   map[uuid.UUID]resource
	scans       map[uuid.UUID]uuid.UUID
	findings    map[uuid.UUID]models.Finding
	locations   []models.Location
}

func NewFakeStore() *FakeStore {
	return &FakeStore{
		dataSources: map[uuid.UUID]dataSource{}, resources: map[uuid.UUID]resource{},
		scans: map[uuid.UUID]uuid.UUID{}, findings: map[uuid.UUID]models.Finding{},
	}
}

func (s *FakeStore) DataSource(_ context.Context, projectID, name, typ string) (uuid.UUID, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	id := uuid.New()
	s.dataSources[id] = dataSource{projectID: projectID, name: name, typ: typ}
	return id, nil
}

func (s *FakeStore) Resource(_ context.Context, dataSourceID uuid.UUID, name string) (uuid.UUID, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	id := uuid.New()
	s.resources[id] = resource{dataSourceID: dataSourceID, name: name}
	return id, nil
}

func (s *FakeStore) Scan(_ context.Context, resourceID uuid.UUID) (uuid.UUID, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	id := uuid.New()
	s.scans[id] = resourceID
	return id, nil
}

func (s *FakeStore) Finding(_ context.Context, f FindingSeed) (uuid.UUID, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	id := uuid.New()
	s.findings[id] = models.Finding{
		ID: id, Rule: f.Rule, Severity: "high", Status: f.Status, Fingerprint: "fp-" + id.String(),
		Details: f.Details, ScanID: f.ScanID, ResourceID: f.ResourceID, LastDetectedAt: f.LastDetectedAt,
		CreatedAt: f.LastDetectedAt, UpdatedAt: f.LastDetectedAt,
	}
	return id, nil
}

func (s *FakeStore) Location(_ context.Context, l LocationSeed) (uuid.UUID, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	id := uuid.New()
	s.locations = append(s.locations, models.Location{
		ID: id, FindingID: l.FindingID, ResourceID: l.ResourceID, ScanID: l.ScanID, Fingerprint: l.Fingerprint,
		Rule: s.findings[l.FindingID].Rule, Details: json.RawMessage(`{}`), CreatedAt: l.CreatedAt,
	})
	return id, nil
}

// Get returns a finding as stored, for asserting state in service tests.
func (s *FakeStore) Get(id uuid.UUID) (models.Finding, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	f, ok := s.findings[id]
	return f, ok
}

func (s *FakeStore) locationsOf(findingID uuid.UUID) []models.Location {
	var out []models.Location
	for _, l := range s.locations {
		if l.FindingID == findingID {
			out = append(out, l)
		}
	}
	return out
}

func (s *FakeStore) inScope(f models.Finding, inResource func(uuid.UUID) bool) bool {
	locations := s.locationsOf(f.ID)
	if len(locations) == 0 {
		return inResource(f.ResourceID)
	}
	return slices.ContainsFunc(locations, func(l models.Location) bool { return inResource(l.ResourceID) })
}

func (s *FakeStore) matches(f models.Finding, projectID string, filter models.ListFilter) bool {
	if s.dataSources[s.resources[f.ResourceID].dataSourceID].projectID != projectID {
		return false
	}
	if filter.Status != nil && f.Status != *filter.Status {
		return false
	}
	if filter.ResourceID != nil && !s.inScope(f, func(id uuid.UUID) bool { return id == *filter.ResourceID }) {
		return false
	}
	if filter.DataSourceID != nil && !s.inScope(f, func(id uuid.UUID) bool { return s.resources[id].dataSourceID == *filter.DataSourceID }) {
		return false
	}
	if filter.ScanID != nil && !slices.ContainsFunc(s.locationsOf(f.ID), func(l models.Location) bool { return l.ScanID == *filter.ScanID }) {
		return false
	}
	return true
}

func (s *FakeStore) details(f models.Finding, filter models.ListFilter) models.FindingDetails {
	r := s.resources[f.ResourceID]
	ds := s.dataSources[r.dataSourceID]
	locations := s.locationsOf(f.ID)
	counts := map[uuid.UUID]int{}
	for _, l := range locations {
		counts[l.ResourceID]++
	}
	resources := []models.Resource{}
	for id, count := range counts {
		lr := s.resources[id]
		lds := s.dataSources[lr.dataSourceID]
		resources = append(resources, models.Resource{ID: id, Name: lr.name, DataSourceID: lr.dataSourceID,
			DataSourceName: lds.name, DataSourceType: lds.typ, LocationCount: count})
	}
	first := filter.ResourceID
	if first == nil && filter.ScanID != nil {
		if id, ok := s.scans[*filter.ScanID]; ok {
			first = &id
		}
	}
	rank := func(r models.Resource) int {
		switch {
		case first != nil && r.ID == *first:
			return 0
		case filter.DataSourceID != nil && r.DataSourceID == *filter.DataSourceID:
			return 1
		}
		return 2
	}
	slices.SortFunc(resources, func(a, b models.Resource) int {
		return cmp.Or(cmp.Compare(rank(a), rank(b)), cmp.Compare(b.LocationCount, a.LocationCount),
			cmp.Compare(a.Name, b.Name), cmp.Compare(a.ID.String(), b.ID.String()))
	})
	if len(resources) == 0 {
		resources = []models.Resource{{ID: f.ResourceID, Name: r.name, DataSourceID: r.dataSourceID, DataSourceName: ds.name, DataSourceType: ds.typ}}
	}
	return models.FindingDetails{Finding: f, ProjectID: ds.projectID, DataSourceID: r.dataSourceID, DataSourceName: ds.name,
		DataSourceType: ds.typ, ResourceName: r.name, LocationCount: len(locations), Resources: resources}
}

func statusRank(status string) int { return slices.Index(models.StatusSortOrder, status) }

func (s *FakeStore) ListByProjectID(_ context.Context, projectID string, filter models.ListFilter) ([]models.FindingDetails, int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var found []models.FindingDetails
	for _, f := range s.findings {
		if s.matches(f, projectID, filter) {
			found = append(found, s.details(f, filter))
		}
	}
	slices.SortFunc(found, func(a, b models.FindingDetails) int {
		var c int
		switch filter.OrderBy {
		case models.OrderByRule:
			c = cmp.Compare(a.Rule, b.Rule)
		case models.OrderByResourceName:
			c = cmp.Compare(a.ResourceName, b.ResourceName)
		case models.OrderByAuthor:
			c = cmp.Compare(models.ParseDetails(a.Details).Author, models.ParseDetails(b.Details).Author)
		case models.OrderByStatus:
			c = cmp.Compare(statusRank(a.Status), statusRank(b.Status))
		case models.OrderByCreatedAt:
			c = a.CreatedAt.Compare(b.CreatedAt)
		case models.OrderByLocationCount:
			c = cmp.Compare(a.LocationCount, b.LocationCount)
		default:
			c = a.LastDetectedAt.Compare(b.LastDetectedAt)
		}
		c = cmp.Or(c, cmp.Compare(a.ID.String(), b.ID.String()))
		if filter.Descending {
			return -c
		}
		return c
	})
	total := len(found)
	return page(found, filter.Offset, filter.Limit), total, nil
}

func page[T any](items []T, offset, limit int) []T {
	if offset >= len(items) {
		return nil
	}
	return items[offset:min(offset+limit, len(items))]
}

func (s *FakeStore) CountByProjectID(_ context.Context, projectID string, status string) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	n := 0
	for _, f := range s.findings {
		if s.matches(f, projectID, models.ListFilter{Status: &status}) {
			n++
		}
	}
	return n, nil
}

func (s *FakeStore) FindByIDWithDetails(_ context.Context, id uuid.UUID) (*models.FindingDetails, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	f, ok := s.findings[id]
	if !ok {
		return nil, nil
	}
	d := s.details(f, models.ListFilter{})
	return &d, nil
}

func (s *FakeStore) FindByIDOrLocationIDForUpdate(_ context.Context, id uuid.UUID) (*models.Finding, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if f, ok := s.findings[id]; ok {
		return &f, nil
	}
	for _, l := range s.locations {
		if l.ID == id {
			f := s.findings[l.FindingID]
			return &f, nil
		}
	}
	return nil, nil
}

func (s *FakeStore) Update(_ context.Context, id uuid.UUID, p models.Patch) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	f, ok := s.findings[id]
	if !ok {
		return nil
	}
	if p.Status != nil {
		f.Status = *p.Status
	}
	if p.TriageCommentSet {
		f.TriageComment = p.TriageComment
	}
	if p.Triaged {
		at := p.TriagedAt
		f.TriagedAt, f.TriagedByUserID = &at, p.TriagedByUserID
	}
	if p.ResolvedAtSet {
		f.ResolvedAt = p.ResolvedAt
	}
	f.UpdatedAt = time.Now()
	s.findings[id] = f
	return nil
}

func (s *FakeStore) ListLocations(_ context.Context, findingID uuid.UUID, filter models.LocationFilter) ([]models.Location, int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var found []models.Location
	for _, l := range s.locationsOf(findingID) {
		if filter.ResourceID == nil || l.ResourceID == *filter.ResourceID {
			l.ResourceName = s.resources[l.ResourceID].name
			found = append(found, l)
		}
	}
	slices.SortFunc(found, func(a, b models.Location) int {
		return cmp.Or(b.CreatedAt.Compare(a.CreatedAt), cmp.Compare(b.ID.String(), a.ID.String()))
	})
	total := len(found)
	return page(found, filter.Offset, filter.Limit), total, nil
}

// Snapshot is the restore hook pgtx.NewInMemoryRunner uses to roll back failed work.
func (s *FakeStore) Snapshot() func() {
	s.mu.Lock()
	defer s.mu.Unlock()
	findings := make(map[uuid.UUID]models.Finding, len(s.findings))
	for id, f := range s.findings {
		findings[id] = f
	}
	locations := slices.Clone(s.locations)
	return func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		s.findings, s.locations = findings, locations
	}
}
