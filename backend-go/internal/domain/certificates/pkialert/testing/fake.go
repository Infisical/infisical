// Package pkialerttest holds the in-memory PKI alert store and the contract every store must satisfy.
package pkialerttest

import (
	"context"
	"fmt"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/pkialert/models"
	"github.com/infisical/api/internal/domain/certificates/pkialert/store"
)

// Certificate is a certificate fixture the matching queries run against.
type Certificate struct {
	ID            uuid.UUID
	ProjectID     string
	ApplicationID *uuid.UUID
	CommonName    string
	SerialNumber  string
	ProfileSlug   *string
	NotBefore     time.Time
	NotAfter      time.Time
	Status        string
	Renewed       bool
	Deleted       bool
}

// Seeder creates the rows a contract case needs. Alerts cannot be created through the Store, so the
// contract seeds them directly.
type Seeder interface {
	NewProject(t *testing.T) string
	AddAlert(t *testing.T, rec models.Record)
	AddCertificate(t *testing.T, c Certificate)
	MarkAlerted(t *testing.T, alertID, certificateID uuid.UUID)
}

type FakeStore struct {
	mu      sync.Mutex
	alerts  map[uuid.UUID]models.Record
	certs   []Certificate
	alerted map[uuid.UUID]map[uuid.UUID]bool
}

var _ store.Store = (*FakeStore)(nil)

func NewFakeStore() *FakeStore {
	return &FakeStore{alerts: map[uuid.UUID]models.Record{}, alerted: map[uuid.UUID]map[uuid.UUID]bool{}}
}

func (f *FakeStore) NewProject(*testing.T) string { return uuid.NewString() }

func (f *FakeStore) AddAlert(_ *testing.T, rec models.Record) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.alerts[rec.ID] = rec
}

func (f *FakeStore) AddCertificate(_ *testing.T, c Certificate) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.certs = append(f.certs, c)
}

func (f *FakeStore) MarkAlerted(_ *testing.T, alertID, certificateID uuid.UUID) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.alerted[alertID] == nil {
		f.alerted[alertID] = map[uuid.UUID]bool{}
	}
	f.alerted[alertID][certificateID] = true
}

func (f *FakeStore) Len() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.alerts)
}

func (f *FakeStore) FindByID(_ context.Context, id uuid.UUID) (*models.Alert, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.alerts[id]
	if !ok {
		return nil, nil //nolint:nilnil // absent row is not an error, see store.Store
	}
	return models.Restore(rec), nil
}

func (f *FakeStore) List(_ context.Context, lf store.ListFilter) ([]*models.Alert, int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var matched []models.Record
	for _, rec := range f.alerts {
		switch {
		case rec.ProjectID != lf.ProjectID:
		case lf.Search != nil && *lf.Search != "" && !strings.Contains(strings.ToLower(rec.Name), strings.ToLower(*lf.Search)):
		case lf.EventType != nil && rec.EventType != *lf.EventType:
		case lf.Enabled != nil && (rec.Enabled == nil || *rec.Enabled != *lf.Enabled):
		case lf.ApplicationID != nil && (rec.ApplicationID == nil || *rec.ApplicationID != *lf.ApplicationID):
		default:
			rec.ApplicationName = nil
			matched = append(matched, rec)
		}
	}
	sort.Slice(matched, func(i, j int) bool { return matched[i].CreatedAt.After(matched[j].CreatedAt) })
	total := len(matched)
	matched = page(matched, lf.Limit, lf.Offset)
	out := make([]*models.Alert, len(matched))
	for i, rec := range matched {
		out[i] = models.Restore(rec)
	}
	return out, total, nil
}

func page[T any](items []T, limit, offset int) []T {
	if offset >= len(items) {
		return nil
	}
	items = items[offset:]
	if limit > 0 && limit < len(items) {
		items = items[:limit]
	}
	return items
}

func (f *FakeStore) Delete(_ context.Context, id uuid.UUID) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.alerts, id)
	return nil
}

// MatchCertificates applies the common_name and profile_name filters; SAN filters and internal CAs are
// covered by the Postgres store only.
func (f *FakeStore) MatchCertificates(_ context.Context, q models.MatchQuery) ([]models.MatchedCertificate, int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	now := time.Now()
	var matched []Certificate
	for _, c := range f.certs {
		if c.ProjectID != q.ProjectID || c.Renewed || c.Deleted {
			continue
		}
		if q.ApplicationID != nil && (c.ApplicationID == nil || *c.ApplicationID != *q.ApplicationID) {
			continue
		}
		if (q.LiveOnly || q.Interval != nil) && (!c.NotAfter.After(now) || c.Status == "revoked") {
			continue
		}
		if q.Interval != nil && c.NotAfter.After(addInterval(now, *q.Interval)) {
			continue
		}
		if q.ExcludeAlertedBy != nil && f.alerted[*q.ExcludeAlertedBy][c.ID] {
			continue
		}
		if !matchesFilters(c, q.Filters) {
			continue
		}
		matched = append(matched, c)
	}
	sort.Slice(matched, func(i, j int) bool { return matched[i].NotAfter.Before(matched[j].NotAfter) })
	total := len(matched)
	limit := q.Limit
	if limit <= 0 {
		limit = 10
	}
	out := []models.MatchedCertificate{}
	for _, c := range page(matched, limit, q.Offset) {
		origin := models.OriginUnknown
		if c.ProfileSlug != nil {
			origin = models.OriginProfile
		}
		out = append(out, models.MatchedCertificate{
			ID: c.ID, SerialNumber: c.SerialNumber, CommonName: c.CommonName, SAN: []string{}, ProfileName: c.ProfileSlug,
			EnrollmentType: origin, NotBefore: c.NotBefore, NotAfter: c.NotAfter, Status: c.Status,
		})
	}
	return out, total, nil
}

// addInterval adds a Postgres interval of the form models.PostgresInterval produces.
func addInterval(t time.Time, interval string) time.Time {
	var n int
	var unit string
	if _, err := fmt.Sscanf(interval, "%d %s", &n, &unit); err != nil {
		return t
	}
	switch unit {
	case "days":
		return t.AddDate(0, 0, n)
	case "weeks":
		return t.AddDate(0, 0, 7*n)
	case "months":
		return t.AddDate(0, n, 0)
	case "years":
		return t.AddDate(n, 0, 0)
	}
	return t
}

func matchesFilters(c Certificate, rules []models.FilterRule) bool {
	for _, r := range rules {
		var value string
		switch r.Field {
		case models.FieldCommonName:
			value = c.CommonName
		case models.FieldProfileName:
			if c.ProfileSlug == nil {
				return false
			}
			value = *c.ProfileSlug
		default:
			continue
		}
		if !matchesText(value, r) {
			return false
		}
	}
	return true
}

func matchesText(value string, r models.FilterRule) bool {
	lower := strings.ToLower(value)
	switch r.Operator {
	case models.OpEquals:
		return r.Value.Str != nil && value == *r.Value.Str
	case models.OpMatches:
		if r.Value.IsList() {
			for _, v := range r.Value.List {
				if value == v {
					return true
				}
			}
			return false
		}
		return r.Value.Str != nil && strings.Contains(lower, strings.ToLower(*r.Value.Str))
	case models.OpContains:
		for _, v := range r.Value.Strings() {
			if strings.Contains(lower, strings.ToLower(v)) {
				return true
			}
		}
		return false
	case models.OpStartsWith:
		return r.Value.Str != nil && strings.HasPrefix(lower, strings.ToLower(*r.Value.Str))
	case models.OpEndsWith:
		return r.Value.Str != nil && strings.HasSuffix(lower, strings.ToLower(*r.Value.Str))
	}
	return true
}
