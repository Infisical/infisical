// Package mfatest holds the in-memory MFA store and cipher for unit tests and the contract every
// store.Store implementation must pass.
package mfatest

import (
	"context"
	"slices"
	"sync"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/mfa/models"
)

type FakeStore struct {
	mu       sync.Mutex
	totp     map[string]models.TotpRecord
	codes    map[string]models.RecoveryCodeRecord
	webAuthn map[string]int
}

func NewFakeStore() *FakeStore {
	return &FakeStore{totp: map[string]models.TotpRecord{}, codes: map[string]models.RecoveryCodeRecord{}, webAuthn: map[string]int{}}
}

// SeedWebAuthnCredentials gives a user registered passkeys, as the WebAuthn registration would have.
func (f *FakeStore) SeedWebAuthnCredentials(userID string, count int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.webAuthn[userID] = count
}

func (f *FakeStore) FindTotp(_ context.Context, userID string) (*models.TotpFactor, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.totp[userID]
	if !ok {
		return nil, nil //nolint:nilnil // absent row is not an error, see store.Store
	}
	rec.EncryptedSecret = slices.Clone(rec.EncryptedSecret)
	return models.RestoreTotp(rec), nil
}

func (f *FakeStore) HasVerifiedTotp(_ context.Context, userID string) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.totp[userID].IsVerified, nil
}

func (f *FakeStore) InsertTotp(_ context.Context, userID string, encryptedSecret []byte) (*models.TotpFactor, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec := models.TotpRecord{ID: uuid.NewString(), UserID: userID, EncryptedSecret: slices.Clone(encryptedSecret)}
	f.totp[userID] = rec
	return models.RestoreTotp(rec), nil
}

func (f *FakeStore) SaveTotpVerified(_ context.Context, factor *models.TotpFactor) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec := factor.Record()
	if stored, ok := f.totp[rec.UserID]; ok && stored.ID == rec.ID {
		stored.IsVerified = rec.IsVerified
		f.totp[rec.UserID] = stored
	}
	return nil
}

func (f *FakeStore) DeleteTotp(_ context.Context, userID string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.totp, userID)
	return nil
}

func (f *FakeStore) CountWebAuthnCredentials(_ context.Context, userID string) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.webAuthn[userID], nil
}

func (f *FakeStore) FindRecoveryCodes(_ context.Context, userID string) (*models.RecoveryCodeSet, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.codes[userID]
	if !ok {
		return nil, nil //nolint:nilnil // absent row is not an error, see store.Store
	}
	rec.EncryptedRecoveryCodes = slices.Clone(rec.EncryptedRecoveryCodes)
	return models.RestoreRecoveryCodes(rec), nil
}

func (f *FakeStore) FindRecoveryCodesForUpdate(ctx context.Context, userID string) (*models.RecoveryCodeSet, error) {
	return f.FindRecoveryCodes(ctx, userID)
}

func (f *FakeStore) ReplaceRecoveryCodes(_ context.Context, set *models.RecoveryCodeSet) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec := set.Record()
	rec.ID = uuid.NewString()
	rec.EncryptedRecoveryCodes = slices.Clone(rec.EncryptedRecoveryCodes)
	f.codes[rec.UserID] = rec
	return nil
}

func (f *FakeStore) SaveRecoveryCodes(_ context.Context, set *models.RecoveryCodeSet) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec := set.Record()
	if stored, ok := f.codes[rec.UserID]; ok && stored.ID == rec.ID {
		stored.EncryptedRecoveryCodes = slices.Clone(rec.EncryptedRecoveryCodes)
		f.codes[rec.UserID] = stored
	}
	return nil
}

func (f *FakeStore) DeleteRecoveryCodes(_ context.Context, userID string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.codes, userID)
	return nil
}

// FakeCipher reverses the bytes, so a test can tell sealed from clear text without a root key.
type FakeCipher struct{}

func (FakeCipher) EncryptWithRootKey(plaintext []byte) ([]byte, error) {
	out := slices.Clone(plaintext)
	slices.Reverse(out)
	return out, nil
}

func (FakeCipher) DecryptWithRootKey(ciphertext []byte) ([]byte, error) {
	return FakeCipher{}.EncryptWithRootKey(ciphertext)
}
