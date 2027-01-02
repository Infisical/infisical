// Package certificatetest holds the in-memory certificate store and the contract every store meets.
package certificatetest

import (
	"context"
	"sort"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certificate/models"
)

type FakeStore struct {
	mu       sync.Mutex
	now      time.Time
	certs    map[uuid.UUID]models.Record
	details  map[uuid.UUID]models.Details
	bodies   map[uuid.UUID]models.Body
	secrets  map[uuid.UUID][]byte
	metadata map[uuid.UUID][]models.MetadataEntry
	orgs     map[string]uuid.UUID
	requests map[uuid.UUID]models.Requester
	signers  map[uuid.UUID]bool
	syncs    map[uuid.UUID][]uuid.UUID
}

func NewFakeStore() *FakeStore {
	return &FakeStore{
		now:      time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC),
		certs:    map[uuid.UUID]models.Record{},
		details:  map[uuid.UUID]models.Details{},
		bodies:   map[uuid.UUID]models.Body{},
		secrets:  map[uuid.UUID][]byte{},
		metadata: map[uuid.UUID][]models.MetadataEntry{},
		orgs:     map[string]uuid.UUID{},
		requests: map[uuid.UUID]models.Requester{},
		signers:  map[uuid.UUID]bool{},
		syncs:    map[uuid.UUID][]uuid.UUID{},
	}
}

// AddProject records which organization a project belongs to.
func (f *FakeStore) AddProject(projectID string, orgID uuid.UUID) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.orgs[projectID] = orgID
}

// MarkDeleted soft deletes a certificate the way the delete flow does: the row stays, its body and key go.
func (f *FakeStore) MarkDeleted(id uuid.UUID, at time.Time) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec := f.certs[id]
	rec.DeletedAt = &at
	f.certs[id] = rec
	delete(f.bodies, id)
	delete(f.secrets, id)
}

func (f *FakeStore) AddMetadata(certID uuid.UUID, key, value string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.metadata[certID] = append(f.metadata[certID], models.MetadataEntry{Key: key, Value: value})
}

// SetJoinedDetails sets the names the Postgres store joins from other tables (CA, profile, application).
func (f *FakeStore) SetJoinedDetails(certID uuid.UUID, d models.Details) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.details[certID] = d
}

// Snapshot copies the state and returns a function that puts it back.
func (f *FakeStore) Snapshot() (restore func()) {
	f.mu.Lock()
	defer f.mu.Unlock()
	certs := copyMap(f.certs)
	bodies := copyMap(f.bodies)
	secrets := copyMap(f.secrets)
	metadata := copyMap(f.metadata)
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.certs, f.bodies, f.secrets, f.metadata = certs, bodies, secrets, metadata
	}
}

func copyMap[K comparable, V any](m map[K]V) map[K]V {
	out := make(map[K]V, len(m))
	for k, v := range m {
		out[k] = v
	}
	return out
}

func (f *FakeStore) Create(_ context.Context, cert *models.Certificate) (*models.Certificate, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.now = f.now.Add(time.Second)
	rec := cert.Record()
	rec.CreatedAt, rec.UpdatedAt = f.now, f.now
	f.certs[rec.ID] = rec
	return models.Restore(rec), nil
}

func (f *FakeStore) CreateBody(_ context.Context, certID uuid.UUID, body models.Body) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.bodies[certID] = body
	return nil
}

func (f *FakeStore) CreateSecret(_ context.Context, certID uuid.UUID, encryptedPrivateKey []byte) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.secrets[certID] = encryptedPrivateKey
	return nil
}

func (f *FakeStore) FindByID(_ context.Context, id uuid.UUID) (*models.Certificate, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.certs[id]
	if !ok {
		return nil, nil
	}
	return models.Restore(rec), nil
}

func (f *FakeStore) findBySerial(orgID uuid.UUID, serialNumber string) *models.Record {
	var matches []models.Record
	for _, rec := range f.certs {
		if rec.SerialNumber == serialNumber && f.orgs[rec.ProjectID] == orgID {
			matches = append(matches, rec)
		}
	}
	if len(matches) == 0 {
		return nil
	}
	sort.Slice(matches, func(i, j int) bool {
		a, b := matches[i].DeletedAt, matches[j].DeletedAt
		if a == nil || b == nil {
			return a == nil && b != nil
		}
		return a.After(*b)
	})
	return &matches[0]
}

func (f *FakeStore) FindBySerialNumberInOrg(_ context.Context, orgID uuid.UUID, serialNumber string) (*models.Certificate, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec := f.findBySerial(orgID, serialNumber)
	if rec == nil {
		return nil, nil
	}
	return models.Restore(*rec), nil
}

func (f *FakeStore) detailsOf(rec models.Record) *models.Details {
	d := f.details[rec.ID]
	d.Certificate = models.Restore(rec)
	_, d.HasPrivateKey = f.secrets[rec.ID]
	if d.EnrollmentType == nil && (rec.CaID != nil || rec.Source == nil || (*rec.Source != "imported" && *rec.Source != "discovered")) {
		api := "api"
		d.EnrollmentType = &api
	}
	return &d
}

func (f *FakeStore) FindDetailsByID(_ context.Context, id uuid.UUID) (*models.Details, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.certs[id]
	if !ok {
		return nil, nil
	}
	return f.detailsOf(rec), nil
}

func (f *FakeStore) FindDetailsBySerialNumberInOrg(_ context.Context, orgID uuid.UUID, serialNumber string) (*models.Details, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec := f.findBySerial(orgID, serialNumber)
	if rec == nil {
		return nil, nil
	}
	return f.detailsOf(*rec), nil
}

func (f *FakeStore) FindBody(_ context.Context, certID uuid.UUID) (*models.Body, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	body, ok := f.bodies[certID]
	if !ok {
		return nil, nil
	}
	return &body, nil
}

func (f *FakeStore) FindEncryptedPrivateKey(_ context.Context, certID uuid.UUID) ([]byte, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.secrets[certID], nil
}

func (f *FakeStore) ListMetadata(_ context.Context, certID uuid.UUID) ([]models.MetadataEntry, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]models.MetadataEntry(nil), f.metadata[certID]...), nil
}

// SetRequester records the request that produced a certificate.
func (f *FakeStore) SetRequester(certID uuid.UUID, r models.Requester) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.requests[certID] = r
}

func (f *FakeStore) FindLatestRenewalOf(_ context.Context, cert *models.Certificate) (*uuid.UUID, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	anchor, ok := f.certs[cert.ID()]
	if !ok {
		return nil, nil
	}
	var best *models.Record
	for _, rec := range f.certs {
		if rec.OrderID != anchor.OrderID || rec.Status == models.StatusRevoked || rec.DeletedAt != nil || !rec.NotAfter.After(time.Now()) {
			continue
		}
		if !later(rec, anchor) {
			continue
		}
		if best == nil || later(rec, *best) {
			r := rec
			best = &r
		}
	}
	if best == nil {
		return nil, nil
	}
	return &best.ID, nil
}

func later(a, b models.Record) bool {
	if !a.CreatedAt.Equal(b.CreatedAt) {
		return a.CreatedAt.After(b.CreatedAt)
	}
	return a.ID.String() > b.ID.String()
}

func (f *FakeStore) FindRequester(_ context.Context, certID uuid.UUID) (*models.Requester, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r, ok := f.requests[certID]
	if !ok {
		return nil, nil
	}
	return &r, nil
}

// DropSecret removes a certificate's stored private key.
func (f *FakeStore) DropSecret(certID uuid.UUID) {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.secrets, certID)
}
