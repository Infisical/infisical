// Package hsmconnectortest provides the in-memory Store and the contract every Store must pass.
package hsmconnectortest

import (
	"context"
	"sort"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/hsmconnector/models"
	"github.com/infisical/api/internal/domain/certificates/hsmconnector/store"
)

// FakeStore is an in-memory store.Store for service tests. Certificates and certificate authorities belong to
// other domains, so tests say what references a connector with LinkCertificate and LinkCertificateAuthority.
type FakeStore struct {
	mu         sync.Mutex
	connectors map[uuid.UUID]models.Record
	certs      map[uuid.UUID][]fakeCertificate
	cas        map[uuid.UUID][]models.LinkedCertificateAuthority
	seq        int
}

type fakeCertificate struct {
	models.LinkedCertificate
	deleted bool
}

var _ store.Store = (*FakeStore)(nil)

func NewFakeStore() *FakeStore {
	return &FakeStore{
		connectors: map[uuid.UUID]models.Record{},
		certs:      map[uuid.UUID][]fakeCertificate{},
		cas:        map[uuid.UUID][]models.LinkedCertificateAuthority{},
	}
}

// tick returns strictly increasing times so creation order is stable without sleeping.
func (f *FakeStore) tick() time.Time {
	f.seq++
	return time.Unix(0, 0).Add(time.Duration(f.seq) * time.Millisecond)
}

// LinkCertificate makes a certificate reference the connector; softDeleted marks it as already deleted.
func (f *FakeStore) LinkCertificate(connectorID uuid.UUID, commonName string, softDeleted bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.certs[connectorID] = append(f.certs[connectorID], fakeCertificate{
		LinkedCertificate: models.LinkedCertificate{ID: uuid.New(), CommonName: commonName, Status: "active", CreatedAt: f.tick()},
		deleted:           softDeleted,
	})
}

func (f *FakeStore) LinkCertificateAuthority(connectorID uuid.UUID, name string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.cas[connectorID] = append(f.cas[connectorID], models.LinkedCertificateAuthority{
		ID: uuid.New(), Name: name, Status: "active", Type: "root", CreatedAt: f.tick(),
	})
}

// Snapshot copies the state and returns a function that puts it back, for pgtx.NewInMemoryRunner.
func (f *FakeStore) Snapshot() (restore func()) {
	f.mu.Lock()
	defer f.mu.Unlock()
	connectors := make(map[uuid.UUID]models.Record, len(f.connectors))
	for id, rec := range f.connectors {
		connectors[id] = rec
	}
	certs := make(map[uuid.UUID][]fakeCertificate, len(f.certs))
	for id, list := range f.certs {
		certs[id] = append([]fakeCertificate(nil), list...)
	}
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.connectors, f.certs = connectors, certs
	}
}

func (f *FakeStore) Create(_ context.Context, connector *models.Connector) (*models.Connector, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec := connector.Record()
	for _, existing := range f.connectors {
		if existing.ProjectID == rec.ProjectID && existing.Name == rec.Name {
			return nil, store.ErrNameTaken
		}
	}
	rec.CreatedAt = f.tick()
	rec.UpdatedAt = rec.CreatedAt
	f.connectors[rec.ID] = rec
	return models.Restore(rec), nil
}

func (f *FakeStore) FindByID(_ context.Context, id uuid.UUID) (*models.Connector, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if rec, ok := f.connectors[id]; ok {
		return models.Restore(rec), nil
	}
	return nil, nil //nolint:nilnil // absent row is not an error, see Store
}

func (f *FakeStore) ListByProject(_ context.Context, projectID string) ([]*models.Connector, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var recs []models.Record
	for _, rec := range f.connectors {
		if rec.ProjectID == projectID {
			recs = append(recs, rec)
		}
	}
	sort.Slice(recs, func(i, j int) bool { return recs[i].CreatedAt.After(recs[j].CreatedAt) })
	connectors := make([]*models.Connector, len(recs))
	for i, rec := range recs {
		connectors[i] = models.Restore(rec)
	}
	return connectors, nil
}

func (f *FakeStore) Save(_ context.Context, connector *models.Connector) (*models.Connector, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec := connector.Record()
	stored, ok := f.connectors[rec.ID]
	if !ok {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	for id, existing := range f.connectors {
		if id != rec.ID && existing.ProjectID == stored.ProjectID && existing.Name == rec.Name {
			return nil, store.ErrNameTaken
		}
	}
	rec.ProjectID, rec.CreatedAt, rec.UpdatedAt = stored.ProjectID, stored.CreatedAt, f.tick()
	f.connectors[rec.ID] = rec
	return models.Restore(rec), nil
}

func (f *FakeStore) Delete(_ context.Context, id uuid.UUID) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.certs[id]) > 0 || len(f.cas[id]) > 0 {
		return store.ErrInUse
	}
	delete(f.connectors, id)
	return nil
}

func (f *FakeStore) CountCertificates(_ context.Context, id uuid.UUID) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.certs[id]), nil
}

func (f *FakeStore) CountCertificateAuthorities(_ context.Context, id uuid.UUID) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.cas[id]), nil
}

func (f *FakeStore) DetachDeletedCertificates(_ context.Context, id uuid.UUID) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	var kept []fakeCertificate
	for _, cert := range f.certs[id] {
		if !cert.deleted {
			kept = append(kept, cert)
		}
	}
	f.certs[id] = kept
	return nil
}

func (f *FakeStore) ListLinkedResources(_ context.Context, id uuid.UUID, filter store.LinkedResourcesFilter) (*models.LinkedResources, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	linked := &models.LinkedResources{Certificates: []models.LinkedCertificate{}, CertificateAuthorities: []models.LinkedCertificateAuthority{}}
	var live []models.LinkedCertificate
	for _, cert := range f.certs[id] {
		if !cert.deleted {
			live = append(live, cert.LinkedCertificate)
		}
	}
	sort.Slice(live, func(i, j int) bool { return live[i].CreatedAt.After(live[j].CreatedAt) })
	linked.TotalCount = len(live)
	for i := filter.Offset; i < len(live) && len(linked.Certificates) < filter.Limit; i++ {
		linked.Certificates = append(linked.Certificates, live[i])
	}
	if filter.IncludeCertificateAuthorities {
		linked.CertificateAuthorities = append(linked.CertificateAuthorities, f.cas[id]...)
		sort.Slice(linked.CertificateAuthorities, func(i, j int) bool {
			return linked.CertificateAuthorities[i].CreatedAt.After(linked.CertificateAuthorities[j].CreatedAt)
		})
	}
	return linked, nil
}
