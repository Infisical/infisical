// Package auditreporttest holds the in-memory audit report store and the store contract.
package auditreporttest

import (
	"context"
	"slices"
	"sort"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/auditreport/models"
	"github.com/infisical/api/internal/domain/secretsmanager/auditreport/store"
)

// FakeStore keeps audit reports in memory. Its locks are no-ops: the in-memory runner runs one
// transaction at a time.
type FakeStore struct {
	mu    sync.Mutex
	rows  map[string]models.Report
	clock time.Time
}

func NewFakeStore() *FakeStore {
	return &FakeStore{rows: map[string]models.Report{}, clock: time.Date(2024, 1, 1, 0, 0, 0, 0, time.UTC)}
}

// Snapshot returns a func restoring the current rows, for pgtx.NewInMemoryRunner.
func (f *FakeStore) Snapshot() func() {
	f.mu.Lock()
	defer f.mu.Unlock()
	saved := make(map[string]models.Report, len(f.rows))
	for k, v := range f.rows {
		saved[k] = v
	}
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.rows = saved
	}
}

// Seed adds a row as stored, keeping its ID and timestamps when set.
func (f *FakeStore) Seed(r *models.Report) *models.Report {
	f.mu.Lock()
	defer f.mu.Unlock()
	c := *r
	if c.ID == "" {
		c.ID = uuid.NewString()
	}
	if c.CreatedAt.IsZero() {
		f.clock = f.clock.Add(time.Second)
		c.CreatedAt, c.UpdatedAt = f.clock, f.clock
	}
	if c.EmailRecipients == nil {
		c.EmailRecipients = []string{}
	}
	f.rows[c.ID] = c
	return &c
}

// All returns every row, ordered by ID.
func (f *FakeStore) All() []models.Report {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]models.Report, 0, len(f.rows))
	for _, r := range f.rows {
		out = append(out, r)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out
}

func (f *FakeStore) FindByID(_ context.Context, id string) (*models.Report, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r, ok := f.rows[id]
	if !ok {
		return nil, nil
	}
	return &r, nil
}

func (f *FakeStore) filter(keep func(models.Report) bool) []models.Report {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []models.Report
	for _, r := range f.rows {
		if keep(r) {
			out = append(out, r)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].CreatedAt.After(out[j].CreatedAt) })
	return out
}

func window(list []models.Report, page store.Page) []models.Report {
	out := []models.Report{}
	for i := page.Offset; i < len(list) && i < page.Offset+page.Limit; i++ {
		out = append(out, list[i])
	}
	return out
}

func inProject(projectID string) func(models.Report) bool {
	return func(r models.Report) bool { return r.InProject(projectID) }
}

func inOrg(orgID string) func(models.Report) bool {
	return func(r models.Report) bool { return r.InOrg(orgID) }
}

func inFlight(scope func(models.Report) bool) func(models.Report) bool {
	return func(r models.Report) bool {
		return scope(r) && slices.Contains([]models.Status{models.StatusPending, models.StatusProcessing}, r.Status)
	}
}

func (f *FakeStore) ListByProject(_ context.Context, projectID string, page store.Page) ([]models.Report, error) {
	return window(f.filter(inProject(projectID)), page), nil
}

func (f *FakeStore) CountByProject(_ context.Context, projectID string) (int, error) {
	return len(f.filter(inProject(projectID))), nil
}

func (f *FakeStore) ListByOrg(_ context.Context, orgID string, page store.Page) ([]models.Report, error) {
	return window(f.filter(inOrg(orgID)), page), nil
}

func (f *FakeStore) CountByOrg(_ context.Context, orgID string) (int, error) {
	return len(f.filter(inOrg(orgID))), nil
}

func (f *FakeStore) CountInFlightByProject(_ context.Context, projectID string) (int, error) {
	return len(f.filter(inFlight(inProject(projectID)))), nil
}

func (f *FakeStore) CountInFlightByOrg(_ context.Context, orgID string) (int, error) {
	return len(f.filter(inFlight(inOrg(orgID)))), nil
}

func (f *FakeStore) LockProjectRequests(context.Context, string) error { return nil }
func (f *FakeStore) LockOrgRequests(context.Context, string) error     { return nil }

func (f *FakeStore) Create(_ context.Context, r *models.Report) (*models.Report, error) {
	c := *r
	c.ID, c.CreatedAt = "", time.Time{}
	return f.Seed(&c), nil
}

func (f *FakeStore) Delete(_ context.Context, id string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.rows, id)
	return nil
}

func (f *FakeStore) update(id string, change func(r *models.Report)) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	r, ok := f.rows[id]
	if !ok {
		return nil
	}
	change(&r)
	f.clock = f.clock.Add(time.Second)
	r.UpdatedAt = f.clock
	f.rows[id] = r
	return nil
}

func (f *FakeStore) MarkProcessing(_ context.Context, id string) error {
	return f.update(id, func(r *models.Report) { r.Status = models.StatusProcessing })
}

func (f *FakeStore) MarkDelivered(_ context.Context, id string, status models.Status, results []models.ResultEntry) error {
	return f.update(id, func(r *models.Report) {
		r.Status, r.ResultSummary, r.ErrorMessage = status, append([]models.ResultEntry{}, results...), nil
	})
}

func (f *FakeStore) MarkFailed(_ context.Context, id, message string) error {
	return f.update(id, func(r *models.Report) { r.Status, r.ErrorMessage = models.StatusFailed, &message })
}
