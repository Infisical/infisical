// Package externalcatest provides the in-memory Store and the contract every Store must pass.
package externalcatest

import (
	"context"
	"encoding/json"
	"maps"
	"sort"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/externalca/models"
	"github.com/infisical/api/internal/domain/certificates/externalca/store"
)

// FakeStore is an in-memory store.Store for service tests. Profiles and OrgOf are set by tests to stand
// in for the tables other domains own.
type FakeStore struct {
	mu       sync.Mutex
	cas      map[uuid.UUID]models.Record
	grants   []store.Grant
	Profiles map[uuid.UUID][]string
	// OrgOf maps a project to its org, for CountCAs.
	OrgOf  map[string]uuid.UUID
	seq    int
	alerts map[uuid.UUID]fakeAlert
}

type fakeAlert struct {
	projectID string
	alert     models.CAAlert
}

var _ store.Store = (*FakeStore)(nil)

func NewFakeStore() *FakeStore {
	return &FakeStore{cas: map[uuid.UUID]models.Record{}, Profiles: map[uuid.UUID][]string{}, OrgOf: map[string]uuid.UUID{}, alerts: map[uuid.UUID]fakeAlert{}}
}

// Snapshot captures the state and returns a function restoring it, for pgtx.NewInMemoryRunner.
func (f *FakeStore) Snapshot() func() {
	f.mu.Lock()
	defer f.mu.Unlock()
	cas := maps.Clone(f.cas)
	grants := append([]store.Grant(nil), f.grants...)
	alerts := maps.Clone(f.alerts)
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.cas, f.grants, f.alerts = cas, grants, alerts
	}
}

// Grants returns the grants held, for assertions.
func (f *FakeStore) Grants() []store.Grant {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]store.Grant(nil), f.grants...)
}

func (f *FakeStore) tick() time.Time {
	f.seq++
	return time.Unix(0, 0).Add(time.Duration(f.seq) * time.Millisecond)
}

func (f *FakeStore) FindByID(_ context.Context, id uuid.UUID, _ bool) (*models.CertificateAuthority, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.cas[id]
	if !ok {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	return models.Restore(&rec), nil
}

// FindByName only sees external CAs, the only kind the fake holds.
func (f *FakeStore) FindByName(_ context.Context, projectID, name string, _ bool) (*store.NameMatch, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for id := range f.cas {
		if rec := f.cas[id]; rec.ProjectID == projectID && rec.Name == name {
			return &store.NameMatch{ID: rec.ID, External: true}, nil
		}
	}
	return nil, nil //nolint:nilnil // absent row is not an error, see Store
}

func (f *FakeStore) ListByProject(_ context.Context, projectID string, typ models.Type) ([]*models.CertificateAuthority, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var recs []models.Record
	for id := range f.cas {
		if rec := f.cas[id]; rec.ProjectID == projectID && rec.Type == typ {
			recs = append(recs, rec)
		}
	}
	sort.Slice(recs, func(i, j int) bool { return recs[i].CreatedAt.Before(recs[j].CreatedAt) })
	out := make([]*models.CertificateAuthority, 0, len(recs))
	for i := range recs {
		out = append(out, models.Restore(&recs[i]))
	}
	return out, nil
}

func (f *FakeStore) nameTaken(projectID, name string, except uuid.UUID) bool {
	for id := range f.cas {
		if rec := f.cas[id]; rec.ProjectID == projectID && rec.Name == name && rec.ID != except {
			return true
		}
	}
	return false
}

func (f *FakeStore) Create(_ context.Context, ca *models.CertificateAuthority) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec := ca.Record()
	if f.nameTaken(rec.ProjectID, rec.Name, rec.ID) {
		return store.ErrDuplicateName
	}
	rec.CreatedAt = f.tick()
	rec.UpdatedAt = rec.CreatedAt
	rec.Configuration = maps.Clone(rec.Configuration)
	f.cas[rec.ID] = rec
	return nil
}

func (f *FakeStore) Update(_ context.Context, ca *models.CertificateAuthority) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec := ca.Record()
	stored, ok := f.cas[rec.ID]
	if !ok {
		return nil
	}
	if f.nameTaken(rec.ProjectID, rec.Name, rec.ID) {
		return store.ErrDuplicateName
	}
	stored.Name, stored.Status, stored.HasDeleteProtection = rec.Name, rec.Status, rec.HasDeleteProtection
	stored.AppConnectionID, stored.DNSAppConnectionID = rec.AppConnectionID, rec.DNSAppConnectionID
	stored.Configuration = maps.Clone(rec.Configuration)
	stored.UpdatedAt = f.tick()
	f.cas[rec.ID] = stored
	return nil
}

func (f *FakeStore) DeleteUnprotected(_ context.Context, id uuid.UUID) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.cas[id]
	if !ok || rec.HasDeleteProtection {
		return false, nil
	}
	if len(f.Profiles[id]) > 0 {
		return false, &store.ReferencedError{ByProfile: true}
	}
	delete(f.cas, id)
	return true, nil
}

func (f *FakeStore) LockProjectDeletes(context.Context, string) error { return nil }

func (f *FakeStore) ProfileNamesUsing(_ context.Context, caID uuid.UUID) ([]string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.Profiles[caID]...), nil
}

func (f *FakeStore) CountCAs(_ context.Context, orgID *uuid.UUID) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	count := 0
	for id := range f.cas {
		if orgID == nil || f.OrgOf[f.cas[id].ProjectID] == *orgID {
			count++
		}
	}
	return count, nil
}

func (f *FakeStore) GrantAdmin(_ context.Context, g store.Grant) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if g.UserID == nil && g.IdentityID == nil {
		return nil
	}
	for _, held := range f.grants {
		if held.CAID == g.CAID && equalID(held.UserID, g.UserID) && equalID(held.IdentityID, g.IdentityID) {
			return nil
		}
	}
	f.grants = append(f.grants, g)
	return nil
}

func (f *FakeStore) DeleteGrants(_ context.Context, _ uuid.UUID, _ string, caID uuid.UUID) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	kept := f.grants[:0]
	for _, g := range f.grants {
		if g.CAID != caID {
			kept = append(kept, g)
		}
	}
	f.grants = kept
	return nil
}

func equalID(a, b *uuid.UUID) bool {
	if a == nil || b == nil {
		return a == b
	}
	return *a == *b
}

// SeedAlert stands in for a CA alert of the project naming caIDs; it returns the alert's id.
func (f *FakeStore) SeedAlert(projectID string, caIDs ...string) uuid.UUID {
	f.mu.Lock()
	defer f.mu.Unlock()
	id := uuid.New()
	condition, err := json.Marshal(map[string]any{"caIds": caIDs})
	if err != nil {
		panic(err)
	}
	f.alerts[id] = fakeAlert{projectID: projectID, alert: models.RestoreCAAlert(id, condition)}
	return id
}

// HasAlert reports whether the alert is still stored.
func (f *FakeStore) HasAlert(id uuid.UUID) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	_, ok := f.alerts[id]
	return ok
}

func (f *FakeStore) ListCAAlertsForUpdate(_ context.Context, projectID string) ([]models.CAAlert, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []models.CAAlert
	for _, a := range f.alerts {
		if a.projectID == projectID {
			out = append(out, a.alert)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID.String() < out[j].ID.String() })
	return out, nil
}

func (f *FakeStore) LiveCAIDs(_ context.Context, projectID string, ids []uuid.UUID) ([]uuid.UUID, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var live []uuid.UUID
	for _, id := range ids {
		if rec, ok := f.cas[id]; ok && rec.ProjectID == projectID {
			live = append(live, id)
		}
	}
	return live, nil
}

func (f *FakeStore) DeleteAlerts(_ context.Context, ids []uuid.UUID) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, id := range ids {
		delete(f.alerts, id)
	}
	return nil
}
