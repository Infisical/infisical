package certificatetest

import (
	"context"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certificate/models"
)

// UseForSigner records that a code signing signer uses the certificate.
func (f *FakeStore) UseForSigner(certID uuid.UUID) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.signers[certID] = true
}

// LinkToSync records that a PKI sync holds the certificate.
func (f *FakeStore) LinkToSync(certID, syncID uuid.UUID) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.syncs[certID] = append(f.syncs[certID], syncID)
}

// HasMaterial reports whether the certificate's body or private key is still stored.
func (f *FakeStore) HasMaterial(certID uuid.UUID) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	_, body := f.bodies[certID]
	_, key := f.secrets[certID]
	return body || key
}

func (f *FakeStore) LockSerialNumber(context.Context, string) error { return nil }

func (f *FakeStore) FindByIDForUpdate(ctx context.Context, id uuid.UUID) (*models.Certificate, error) {
	return f.FindByID(ctx, id)
}

func (f *FakeStore) IsUsedBySigner(_ context.Context, certID uuid.UUID) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.signers[certID], nil
}

func (f *FakeStore) SoftDelete(_ context.Context, id uuid.UUID, change models.Change) (*models.Certificate, []uuid.UUID, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.certs[id]
	if !ok || rec.DeletedAt != nil {
		return nil, nil, nil
	}
	f.now = f.now.Add(time.Second)
	at := f.now
	via := string(change.Via)
	rec.DeletedAt, rec.DeletedByActorType, rec.DeletedByActorID = &at, &change.ActorType, change.ActorID
	rec.DeletedByActorName, rec.DeletedVia, rec.UpdatedAt = change.ActorName, &via, at
	f.certs[id] = rec
	delete(f.bodies, id)
	delete(f.secrets, id)
	seen := map[uuid.UUID]bool{}
	var syncIDs []uuid.UUID
	for _, s := range f.syncs[id] {
		if !seen[s] {
			seen[s] = true
			syncIDs = append(syncIDs, s)
		}
	}
	return models.Restore(rec), syncIDs, nil
}
