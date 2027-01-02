// Package codesigningtest provides the in-memory Store and the contract every Store must pass.
package codesigningtest

import (
	"context"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/codesigning/models"
	"github.com/infisical/api/internal/domain/certificates/codesigning/store"
)

// FakeStore is an in-memory store.Store for service tests. Rows other tables hold (certificates, issuance
// requests, revocations, operations) are seeded directly.
type FakeStore struct {
	mu             sync.Mutex
	signers        map[uuid.UUID]models.Record
	certificates   map[uuid.UUID]models.CertificateDetail
	requests       map[uuid.UUID]models.IssuanceRequest
	revocations    map[uuid.UUID]models.Revocation
	operations     []models.Operation
	dir            fakeDirectory
	material       map[uuid.UUID]models.CertificateMaterial
	policySteps    map[uuid.UUID]int
	signerRequests []models.SignerRequest
}

var _ store.Store = (*FakeStore)(nil)

func NewFakeStore() *FakeStore {
	return &FakeStore{
		signers:      map[uuid.UUID]models.Record{},
		certificates: map[uuid.UUID]models.CertificateDetail{},
		requests:     map[uuid.UUID]models.IssuanceRequest{},
		revocations:  map[uuid.UUID]models.Revocation{},
		dir:          newFakeDirectory(),
	}
}

// SeedSigner stores the signer as given, filling the ID and timestamps when zero.
func (f *FakeStore) SeedSigner(rec models.Record) models.Record {
	f.mu.Lock()
	defer f.mu.Unlock()
	if rec.ID == uuid.Nil {
		rec.ID = uuid.New()
	}
	if rec.CreatedAt.IsZero() {
		rec.CreatedAt = time.Now()
	}
	if rec.UpdatedAt.IsZero() {
		rec.UpdatedAt = rec.CreatedAt
	}
	if rec.KeyAlgorithm == "" {
		rec.KeyAlgorithm = "RSA_2048"
	}
	f.signers[rec.ID] = rec
	return rec
}

// SeedCertificate attaches the certificate to the signer.
func (f *FakeStore) SeedCertificate(signerID uuid.UUID, cert models.CertificateDetail) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.certificates[signerID] = cert
}

func (f *FakeStore) SeedIssuanceRequest(signerID uuid.UUID, req models.IssuanceRequest) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.requests[signerID] = req
}

func (f *FakeStore) SeedRevocation(signerID uuid.UUID, rev models.Revocation) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.revocations[signerID] = rev
}

// SeedOperation stores the operation, filling the ID and creation time when zero.
func (f *FakeStore) SeedOperation(op models.Operation) models.Operation {
	f.mu.Lock()
	defer f.mu.Unlock()
	if op.ID == uuid.Nil {
		op.ID = uuid.New()
	}
	if op.CreatedAt.IsZero() {
		op.CreatedAt = time.Now()
	}
	f.operations = append(f.operations, op)
	return op
}

func (f *FakeStore) FindByID(_ context.Context, id uuid.UUID) (*models.Signer, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.signers[id]
	if !ok {
		return nil, nil //nolint:nilnil // absent row is not an error, see store.Store
	}
	return models.Restore(&rec), nil
}

func (f *FakeStore) hasOpenRequest(signerID uuid.UUID) bool {
	req, ok := f.requests[signerID]
	return ok && req.Status == "pending"
}

func (f *FakeStore) FindDetail(_ context.Context, id uuid.UUID) (*models.Detail, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.signers[id]
	if !ok {
		return nil, nil //nolint:nilnil // absent row is not an error, see store.Store
	}
	return &models.Detail{
		Signer:                    models.Restore(&rec),
		Certificate:               f.certificates[id],
		HasOpenCertificateRequest: f.hasOpenRequest(id),
	}, nil
}

func (f *FakeStore) matching(projectID string, q *store.ListQuery) []models.Record {
	var out []models.Record
	search := strings.ToLower(q.Search)
	for _, rec := range f.signers {
		if rec.ProjectID != projectID {
			continue
		}
		if q.SignerIDs != nil && !containsID(q.SignerIDs, rec.ID) {
			continue
		}
		if search != "" {
			commonName := f.certificates[rec.ID].CommonName
			if !strings.Contains(strings.ToLower(rec.Name), search) &&
				(commonName == nil || !strings.Contains(strings.ToLower(*commonName), search)) {
				continue
			}
		}
		out = append(out, rec)
	}
	return out
}

func containsID(ids []uuid.UUID, id uuid.UUID) bool {
	for _, candidate := range ids {
		if candidate == id {
			return true
		}
	}
	return false
}

// orderKey returns the sort key and whether it is NULL, which sorts last in either direction.
func (f *FakeStore) orderKey(rec models.Record, by store.OrderBy) (string, bool) {
	switch by {
	case store.OrderByName:
		return rec.Name, false
	case store.OrderByCertificateNotAfter:
		notAfter := f.certificates[rec.ID].NotAfter
		if notAfter == nil {
			return "", true
		}
		return notAfter.UTC().Format(time.RFC3339Nano), false
	case store.OrderByLastSignedAt:
		if rec.LastSignedAt == nil {
			return "", true
		}
		return rec.LastSignedAt.UTC().Format(time.RFC3339Nano), false
	case store.OrderByCreatedAt:
	}
	return rec.CreatedAt.UTC().Format(time.RFC3339Nano), false
}

func (f *FakeStore) List(_ context.Context, projectID string, q *store.ListQuery) ([]models.ListItem, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	recs := f.matching(projectID, q)
	sort.Slice(recs, func(i, j int) bool {
		ki, nullI := f.orderKey(recs[i], q.OrderBy)
		kj, nullJ := f.orderKey(recs[j], q.OrderBy)
		if nullI != nullJ {
			return nullJ
		}
		if ki == kj {
			ki, kj = recs[i].ID.String(), recs[j].ID.String()
		}
		if q.Descending {
			return ki > kj
		}
		return ki < kj
	})
	recs = page(recs, q.Offset, q.Limit)
	items := make([]models.ListItem, len(recs))
	for i, rec := range recs {
		items[i] = models.ListItem{
			Signer:                    models.Restore(&rec),
			Certificate:               f.certificates[rec.ID].CertificateSummary,
			HasOpenCertificateRequest: f.hasOpenRequest(rec.ID),
		}
	}
	return items, nil
}

func page[T any](items []T, offset, limit int) []T {
	if offset >= len(items) {
		return nil
	}
	items = items[offset:]
	if limit < len(items) {
		items = items[:limit]
	}
	return items
}

func (f *FakeStore) Count(_ context.Context, projectID string, q *store.ListQuery) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.matching(projectID, q)), nil
}

func (f *FakeStore) LatestIssuanceRequest(_ context.Context, signerID uuid.UUID) (*models.IssuanceRequest, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	req, ok := f.requests[signerID]
	if !ok {
		return nil, nil //nolint:nilnil // absent row is not an error, see store.Store
	}
	return &req, nil
}

func (f *FakeStore) UnsettledRevocation(_ context.Context, signerID uuid.UUID) (*models.Revocation, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rev, ok := f.revocations[signerID]
	if !ok || (rev.Status != "submitting" && rev.Status != "awaiting_approval" && rev.Status != "failed") {
		return nil, nil //nolint:nilnil // absent row is not an error, see store.Store
	}
	return &rev, nil
}

func (f *FakeStore) UpdateSettings(_ context.Context, signer *models.Signer) (*models.Signer, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	next := signer.Record()
	rec, ok := f.signers[next.ID]
	if !ok {
		return nil, nil //nolint:nilnil // nothing matched, see store.Store
	}
	rec.Name, rec.Description, rec.CertificateRenewBeforeDays = next.Name, next.Description, next.CertificateRenewBeforeDays
	rec.UpdatedAt = time.Now()
	f.signers[rec.ID] = rec
	return models.Restore(&rec), nil
}

func (f *FakeStore) UpdateStatusUnlessRevoked(_ context.Context, signer *models.Signer) (*models.Signer, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	next := signer.Record()
	rec, ok := f.signers[next.ID]
	if !ok || rec.Status == models.StatusRevoked || rec.Status == models.StatusRevocationPending {
		return nil, nil //nolint:nilnil // nothing matched, see store.Store
	}
	rec.Status = next.Status
	rec.UpdatedAt = time.Now()
	f.signers[rec.ID] = rec
	return models.Restore(&rec), nil
}

func (f *FakeStore) signerOperations(signerID uuid.UUID, status *models.OperationStatus) []models.Operation {
	var out []models.Operation
	for _, op := range f.operations {
		if op.SignerID == signerID && (status == nil || op.Status == *status) {
			out = append(out, op)
		}
	}
	return out
}

func (f *FakeStore) ListOperations(_ context.Context, signerID uuid.UUID, q *store.OperationQuery) ([]models.Operation, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	ops := f.signerOperations(signerID, q.Status)
	sort.SliceStable(ops, func(i, j int) bool { return ops[i].CreatedAt.After(ops[j].CreatedAt) })
	return page(ops, q.Offset, q.Limit), nil
}

func (f *FakeStore) CountOperations(_ context.Context, signerID uuid.UUID, status *models.OperationStatus) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.signerOperations(signerID, status)), nil
}

func (f *FakeStore) FindOperation(_ context.Context, id uuid.UUID) (*models.Operation, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, op := range f.operations {
		if op.ID == id {
			return &op, nil
		}
	}
	return nil, nil //nolint:nilnil // absent row is not an error, see store.Store
}

// SeedCertificateMaterial stores a certificate's key location and encrypted key and body.
func (f *FakeStore) SeedCertificateMaterial(m models.CertificateMaterial) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.material == nil {
		f.material = map[uuid.UUID]models.CertificateMaterial{}
	}
	f.material[m.CertificateID] = m
}

func (f *FakeStore) FindCertificateMaterial(_ context.Context, id uuid.UUID) (*models.CertificateMaterial, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	m, ok := f.material[id]
	if !ok {
		return nil, nil //nolint:nilnil // absent row is not an error, see store.Store
	}
	return &m, nil
}

// SeedApprovalPolicySteps sets how many steps an approval policy has.
func (f *FakeStore) SeedApprovalPolicySteps(policyID uuid.UUID, steps int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.policySteps == nil {
		f.policySteps = map[uuid.UUID]int{}
	}
	f.policySteps[policyID] = steps
}

func (f *FakeStore) CountApprovalPolicySteps(_ context.Context, policyID uuid.UUID) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.policySteps[policyID], nil
}

func (f *FakeStore) CreateOperation(_ context.Context, op *models.Operation) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	op.ID = uuid.New()
	f.operations = append(f.operations, *op)
	return nil
}

func (f *FakeStore) MarkSigned(_ context.Context, signerID uuid.UUID, at time.Time) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.signers[signerID]
	if !ok {
		return nil
	}
	rec.LastSignedAt = &at
	f.signers[signerID] = rec
	return nil
}
