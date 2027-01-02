package certauthoritytest

import (
	"context"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certauthority/models"
	"github.com/infisical/api/internal/domain/certificates/certauthority/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func (f *FakeStore) FindSigningConfig(_ context.Context, _ pgtx.ReadFrom, internalCaID uuid.UUID) (*models.SigningConfig, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, r := range f.signingConfigs {
		if r.InternalCaID == internalCaID {
			return models.RestoreSigningConfig(r), nil
		}
	}
	return nil, nil //nolint:nilnil // missing config
}

func (f *FakeStore) CreateSigningConfig(_ context.Context, cfg *models.SigningConfig) (*models.SigningConfig, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec := cfg.Record()
	for _, r := range f.signingConfigs {
		if r.InternalCaID == rec.InternalCaID {
			return nil, store.ErrSigningConfigExists
		}
	}
	rec.ID = uuid.New()
	rec.CreatedAt = time.Now().UTC()
	rec.UpdatedAt = rec.CreatedAt
	f.signingConfigs[rec.ID] = rec
	return models.RestoreSigningConfig(rec), nil
}

func (f *FakeStore) SaveSigningConfig(_ context.Context, cfg *models.SigningConfig) (*models.SigningConfig, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec := cfg.Record()
	stored, ok := f.signingConfigs[rec.ID]
	if !ok {
		return nil, nil //nolint:nilnil // missing config
	}
	stored.ParentCaID, stored.AppConnectionID, stored.Destination = rec.ParentCaID, rec.AppConnectionID, rec.Destination
	stored.LastExternalCertificateID = rec.LastExternalCertificateID
	stored.UpdatedAt = time.Now().UTC()
	f.signingConfigs[rec.ID] = stored
	return models.RestoreSigningConfig(stored), nil
}

func (f *FakeStore) DeleteSigningConfig(_ context.Context, id uuid.UUID) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.signingConfigs, id)
	return nil
}

func (f *FakeStore) hasInternal(internalCaID uuid.UUID) bool {
	for _, r := range f.cas {
		if r.Internal != nil && r.Internal.ID == internalCaID {
			return true
		}
	}
	return false
}

func (f *FakeStore) FindAutoRenewal(_ context.Context, _ pgtx.ReadFrom, internalCaID uuid.UUID) (*models.AutoRenewal, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if !f.hasInternal(internalCaID) {
		return nil, nil //nolint:nilnil // missing internal CA
	}
	return models.RestoreAutoRenewal(f.autoRenewals[internalCaID]), nil
}

func (f *FakeStore) SaveAutoRenewal(_ context.Context, internalCaID uuid.UUID, a *models.AutoRenewal) (*models.AutoRenewal, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if !f.hasInternal(internalCaID) {
		return nil, nil //nolint:nilnil // missing internal CA
	}
	f.autoRenewals[internalCaID] = a.Record()
	return models.RestoreAutoRenewal(f.autoRenewals[internalCaID]), nil
}

// SetAutoRenewal seeds a CA's auto-renewal state, for tests of states only a renewal job reaches.
func (f *FakeStore) SetAutoRenewal(internalCaID uuid.UUID, r models.AutoRenewalRecord) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.autoRenewals[internalCaID] = r
}
