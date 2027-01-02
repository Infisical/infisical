// Package certauthoritytest holds the in-memory certificate authority store and its contract.
package certauthoritytest

import (
	"context"
	"slices"
	"sort"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certauthority/models"
	"github.com/infisical/api/internal/domain/certificates/certauthority/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// FakeStore is an in-memory store.Store. ProjectOrgs maps a project to its org for CountInOrgTree,
// and ProfileReferences marks CAs a certificate profile uses.
type FakeStore struct {
	mu                sync.Mutex
	cas               map[uuid.UUID]models.Record
	secrets           map[uuid.UUID]models.Secret
	certs             map[uuid.UUID]models.Cert
	crls              map[uuid.UUID]models.Crl
	crossSigned       map[uuid.UUID]models.CrossSignedCert
	signingConfigs    map[uuid.UUID]models.SigningConfigRecord
	autoRenewals      map[uuid.UUID]models.AutoRenewalRecord
	ProjectOrgs       map[string]uuid.UUID
	ProfileReferences map[uuid.UUID]bool
}

var _ store.Store = (*FakeStore)(nil)

func NewFakeStore() *FakeStore {
	return &FakeStore{
		cas: map[uuid.UUID]models.Record{}, secrets: map[uuid.UUID]models.Secret{}, certs: map[uuid.UUID]models.Cert{},
		crls: map[uuid.UUID]models.Crl{}, crossSigned: map[uuid.UUID]models.CrossSignedCert{},
		signingConfigs: map[uuid.UUID]models.SigningConfigRecord{}, autoRenewals: map[uuid.UUID]models.AutoRenewalRecord{},
		ProjectOrgs: map[string]uuid.UUID{}, ProfileReferences: map[uuid.UUID]bool{},
	}
}

// Snapshot copies the state and returns a function that restores it, for pgtx.NewInMemoryRunner.
func (f *FakeStore) Snapshot() func() {
	f.mu.Lock()
	defer f.mu.Unlock()
	cas, secrets, certs, crls, cross := cloneMap(f.cas), cloneMap(f.secrets), cloneMap(f.certs), cloneMap(f.crls), cloneMap(f.crossSigned)
	for id, r := range cas {
		cas[id] = cloneRecord(r)
	}
	signing, renewals := cloneMap(f.signingConfigs), cloneMap(f.autoRenewals)
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.cas, f.secrets, f.certs, f.crls, f.crossSigned = cas, secrets, certs, crls, cross
		f.signingConfigs, f.autoRenewals = signing, renewals
	}
}

func cloneMap[K comparable, V any](m map[K]V) map[K]V {
	out := make(map[K]V, len(m))
	for k, v := range m {
		out[k] = v
	}
	return out
}

func cloneRecord(r models.Record) models.Record {
	if r.Internal != nil {
		in := *r.Internal
		in.CrlDistributionPointUrls = append([]string{}, in.CrlDistributionPointUrls...)
		r.Internal = &in
	}
	if r.External != nil {
		ex := *r.External
		r.External = &ex
	}
	return r
}

func (f *FakeStore) restore(r models.Record) *models.CA { return models.Restore(cloneRecord(r)) }

func (f *FakeStore) FindByID(_ context.Context, _ pgtx.ReadFrom, id uuid.UUID) (*models.CA, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r, ok := f.cas[id]
	if !ok {
		return nil, nil //nolint:nilnil // absent row, see store.Store
	}
	return f.restore(r), nil
}

func (f *FakeStore) FindByName(_ context.Context, projectID, name string) (*models.CA, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, r := range f.cas {
		if r.ProjectID == projectID && r.Name == name {
			return f.restore(r), nil
		}
	}
	return nil, nil //nolint:nilnil // absent row, see store.Store
}

func (f *FakeStore) ListByProject(_ context.Context, projectID string, caType *models.Type) ([]*models.CA, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var recs []models.Record
	for _, r := range f.cas {
		if r.ProjectID != projectID {
			continue
		}
		if caType != nil {
			isInternal := r.Internal != nil
			if *caType == models.TypeInternal && !isInternal {
				continue
			}
			if *caType != models.TypeInternal && (r.External == nil || r.External.Type != *caType) {
				continue
			}
		}
		recs = append(recs, r)
	}
	sort.Slice(recs, func(i, j int) bool {
		if !recs[i].CreatedAt.Equal(recs[j].CreatedAt) {
			return recs[i].CreatedAt.Before(recs[j].CreatedAt)
		}
		return recs[i].ID.String() < recs[j].ID.String()
	})
	out := make([]*models.CA, 0, len(recs))
	for _, r := range recs {
		out = append(out, f.restore(r))
	}
	return out, nil
}

func (f *FakeStore) CountInOrgTree(_ context.Context, orgID *uuid.UUID, internalOnly bool) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, r := range f.cas {
		if (orgID == nil || f.ProjectOrgs[r.ProjectID] == *orgID) && (!internalOnly || r.Internal != nil) {
			n++
		}
	}
	return n, nil
}

func (f *FakeStore) Create(_ context.Context, ca *models.CA) (*models.CA, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r := cloneRecord(ca.Record())
	for _, existing := range f.cas {
		if existing.ProjectID == r.ProjectID && existing.Name == r.Name {
			return nil, store.ErrDuplicateName
		}
	}
	now := time.Now().UTC()
	r.ID, r.CreatedAt, r.UpdatedAt = uuid.New(), now, now
	if r.Internal != nil {
		r.Internal.ID = uuid.New()
	}
	f.cas[r.ID] = r
	return f.restore(r), nil
}

func (f *FakeStore) Save(_ context.Context, ca *models.CA) (*models.CA, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r := cloneRecord(ca.Record())
	old, ok := f.cas[r.ID]
	if !ok {
		return nil, nil //nolint:nilnil // absent row, see store.Store
	}
	for id, existing := range f.cas {
		if id != r.ID && existing.ProjectID == r.ProjectID && existing.Name == r.Name {
			return nil, store.ErrDuplicateName
		}
	}
	r.CreatedAt, r.UpdatedAt, r.External = old.CreatedAt, time.Now().UTC(), old.External
	if r.Internal != nil && old.Internal != nil {
		r.Internal.ID, r.Internal.OcspGeneration = old.Internal.ID, old.Internal.OcspGeneration
	}
	f.cas[r.ID] = r
	return f.restore(r), nil
}

func (f *FakeStore) LockProjectDeletes(context.Context, string) error { return nil }

func (f *FakeStore) DeleteUnprotected(_ context.Context, id uuid.UUID) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r, ok := f.cas[id]
	if !ok || r.HasDeleteProtection {
		return false, nil
	}
	if f.ProfileReferences[id] {
		return false, store.ErrReferencedByProfile
	}
	delete(f.cas, id)
	for sid, s := range f.secrets {
		if s.CaID == id {
			delete(f.secrets, sid)
		}
	}
	for cid, c := range f.certs {
		if c.CaID == id {
			delete(f.certs, cid)
		}
	}
	delete(f.crls, id)
	delete(f.crossSigned, id)
	return true, nil
}

func (f *FakeStore) CreateSecret(_ context.Context, s *models.Secret) (*models.Secret, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	cp := *s
	now := time.Now().UTC()
	cp.ID, cp.CreatedAt, cp.UpdatedAt = uuid.New(), now, now
	f.secrets[cp.ID] = cp
	out := cp
	return &out, nil
}

func (f *FakeStore) FindSecret(_ context.Context, _ pgtx.ReadFrom, caID uuid.UUID) (*models.Secret, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var found *models.Secret
	for _, s := range f.secrets {
		if s.CaID == caID && (found == nil || s.CreatedAt.Before(found.CreatedAt)) {
			cp := s
			found = &cp
		}
	}
	return found, nil
}

func (f *FakeStore) CreateCert(_ context.Context, c *models.Cert) (*models.Cert, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	cp := *c
	now := time.Now().UTC()
	cp.ID, cp.CreatedAt, cp.UpdatedAt = uuid.New(), now, now
	f.certs[cp.ID] = cp
	out := cp
	return &out, nil
}

func (f *FakeStore) FindCert(_ context.Context, _ pgtx.ReadFrom, id uuid.UUID) (*models.Cert, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	c, ok := f.certs[id]
	if !ok {
		return nil, nil //nolint:nilnil // absent row, see store.Store
	}
	return &c, nil
}

func (f *FakeStore) ListCerts(_ context.Context, caID uuid.UUID) ([]*models.Cert, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := []*models.Cert{}
	for _, c := range f.certs {
		if c.CaID == caID {
			cp := c
			out = append(out, &cp)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Version < out[j].Version })
	return out, nil
}

func (f *FakeStore) CreateCrl(_ context.Context, c *models.Crl) (*models.Crl, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	cp := *c
	now := time.Now().UTC()
	cp.ID, cp.CreatedAt, cp.UpdatedAt = uuid.New(), now, now
	f.crls[cp.CaID] = cp
	out := cp
	return &out, nil
}

func (f *FakeStore) FindCrl(_ context.Context, _ pgtx.ReadFrom, caID uuid.UUID) (*models.Crl, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	c, ok := f.crls[caID]
	if !ok {
		return nil, nil //nolint:nilnil // absent row, see store.Store
	}
	return &c, nil
}

func (f *FakeStore) FindCrlByID(_ context.Context, id uuid.UUID) (*models.Crl, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, c := range f.crls {
		if c.ID == id {
			return &c, nil
		}
	}
	return nil, nil //nolint:nilnil // absent row, see store.Store
}

func (f *FakeStore) ReplaceCrl(_ context.Context, c *models.Crl, expectedNumber int64) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	old, ok := f.crls[c.CaID]
	if !ok || old.ID != c.ID || old.CrlNumber != expectedNumber {
		return false, nil
	}
	cp := *c
	cp.CreatedAt, cp.UpdatedAt = old.CreatedAt, time.Now().UTC()
	f.crls[c.CaID] = cp
	return true, nil
}

func (f *FakeStore) FindCrossSigned(_ context.Context, caID uuid.UUID) (*models.CrossSignedCert, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	c, ok := f.crossSigned[caID]
	if !ok {
		return nil, nil //nolint:nilnil // absent row, see store.Store
	}
	return &c, nil
}

func (f *FakeStore) SaveCrossSigned(_ context.Context, c *models.CrossSignedCert) (*models.CrossSignedCert, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	cp := *c
	now := time.Now().UTC()
	if old, ok := f.crossSigned[c.CaID]; ok {
		cp.ID, cp.CreatedAt = old.ID, old.CreatedAt
	} else {
		cp.ID, cp.CreatedAt = uuid.New(), now
	}
	cp.UpdatedAt = now
	f.crossSigned[c.CaID] = cp
	out := cp
	return &out, nil
}

func (f *FakeStore) DeleteCrossSigned(_ context.Context, caID uuid.UUID) (*models.CrossSignedCert, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	c, ok := f.crossSigned[caID]
	if !ok {
		return nil, nil //nolint:nilnil // absent row, see store.Store
	}
	delete(f.crossSigned, caID)
	return &c, nil
}

// hierarchy is the CA and its ancestors with their depth above caID; the caller holds f.mu.
func (f *FakeStore) hierarchy(caID uuid.UUID) map[uuid.UUID]int {
	out := map[uuid.UUID]int{}
	id := caID
	for depth := 0; depth <= store.MaxCaHierarchyDepth; depth++ {
		r, ok := f.cas[id]
		if !ok || r.Internal == nil {
			break
		}
		out[id] = depth
		if r.Internal.ParentCaID == nil {
			break
		}
		id = *r.Internal.ParentCaID
	}
	return out
}

func (f *FakeStore) FindValidCrossSignedInHierarchy(_ context.Context, caID uuid.UUID, fingerprints []string, now time.Time) ([]*models.CrossSignedCert, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []*models.CrossSignedCert
	for id := range f.hierarchy(caID) {
		c, ok := f.crossSigned[id]
		if !ok || !c.NotAfter.After(now) || c.NotBefore.After(now) || !slices.Contains(fingerprints, c.PublicKeyFingerprint) {
			continue
		}
		out = append(out, &c)
	}
	return out, nil
}

func (f *FakeStore) LockHierarchyAndFindUnexpiredCrossSigned(_ context.Context, caID uuid.UUID, now time.Time) ([]models.CrossSignedInHierarchy, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []models.CrossSignedInHierarchy
	for id, depth := range f.hierarchy(caID) {
		c, ok := f.crossSigned[id]
		if !ok || !c.NotAfter.After(now) {
			continue
		}
		out = append(out, models.CrossSignedInHierarchy{Cert: c, Depth: depth, CaName: f.cas[id].Name})
	}
	return out, nil
}

func (f *FakeStore) LockCA(context.Context, uuid.UUID) error { return nil }

func (f *FakeStore) FindMaxSubCaDepth(_ context.Context, _ pgtx.ReadFrom, caID uuid.UUID) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	maxDepth := 0
	for id, r := range f.cas {
		if r.Internal == nil || id == caID {
			continue
		}
		depth := 0
		for cur := r.Internal.ParentCaID; cur != nil && depth < store.MaxCaHierarchyDepth; depth++ {
			if *cur == caID {
				maxDepth = max(maxDepth, depth+1)
				break
			}
			parent, ok := f.cas[*cur]
			if !ok || parent.Internal == nil {
				break
			}
			cur = parent.Internal.ParentCaID
		}
	}
	return maxDepth, nil
}
