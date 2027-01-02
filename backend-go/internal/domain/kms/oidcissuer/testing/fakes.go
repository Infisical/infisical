// Package oidcissuertest holds in-memory stand-ins for the OIDC issuer's dependencies.
package oidcissuertest

import (
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"errors"
	"slices"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/kms/oidcissuer/models"
	"github.com/infisical/api/internal/domain/kms/oidcissuer/service"
	"github.com/infisical/api/internal/platform/errutil"
)

// FakeKeys is an in-memory KMS holding real RSA keys, so issued tokens verify. One key pair is
// shared by every key to keep tests fast; Signatures records which key ID signed.
type FakeKeys struct {
	mu         sync.Mutex
	Now        func() time.Time
	private    *rsa.PrivateKey
	keys       map[uuid.UUID][]models.Key
	Generated  int
	Signatures []uuid.UUID
}

func NewFakeKeys(now func() time.Time) *FakeKeys {
	private, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		panic(err)
	}
	return &FakeKeys{Now: now, private: private, keys: map[uuid.UUID][]models.Key{}}
}

// Put stores a key created at the given time.
func (f *FakeKeys) Put(orgID uuid.UUID, name string, createdAt time.Time) models.Key {
	f.mu.Lock()
	defer f.mu.Unlock()
	key := models.Key{ID: uuid.New(), Name: name, CreatedAt: createdAt}
	f.keys[orgID] = append(f.keys[orgID], key)
	return key
}

// Snapshot returns the organization's keys, oldest first.
func (f *FakeKeys) Snapshot(orgID uuid.UUID) []models.Key {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Clone(f.keys[orgID])
}

func (f *FakeKeys) PublicKeyRSA() *rsa.PublicKey { return &f.private.PublicKey }

func (f *FakeKeys) ListReservedSigningKeys(_ context.Context, orgID uuid.UUID) ([]models.Key, error) {
	return f.Snapshot(orgID), nil
}

func (f *FakeKeys) GenerateSigningKey(_ context.Context, orgID uuid.UUID, name string) (models.Key, error) {
	key := f.Put(orgID, name, f.Now())
	f.mu.Lock()
	f.Generated++
	f.mu.Unlock()
	return key, nil
}

func (f *FakeKeys) DeleteKeys(_ context.Context, ids []uuid.UUID) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	for orgID, keys := range f.keys {
		f.keys[orgID] = slices.DeleteFunc(keys, func(key models.Key) bool { return slices.Contains(ids, key.ID) })
	}
	return nil
}

func (f *FakeKeys) exists(id uuid.UUID) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, keys := range f.keys {
		if slices.ContainsFunc(keys, func(key models.Key) bool { return key.ID == id }) {
			return true
		}
	}
	return false
}

func (f *FakeKeys) PublicKey(_ context.Context, id uuid.UUID) ([]byte, error) {
	if !f.exists(id) {
		return nil, errutil.NotFound("KMS with ID '%s' not found", id)
	}
	return x509.MarshalPKIXPublicKey(&f.private.PublicKey)
}

func (f *FakeKeys) SignRS256(_ context.Context, id uuid.UUID, data []byte) ([]byte, error) {
	if !f.exists(id) {
		return nil, errutil.NotFound("KMS with ID '%s' not found", id)
	}
	f.mu.Lock()
	f.Signatures = append(f.Signatures, id)
	f.mu.Unlock()
	digest := sha256.Sum256(data)
	return rsa.SignPKCS1v15(rand.Reader, f.private, crypto.SHA256, digest[:])
}

// FakeLocks grants the rotation lock unless Held is set.
type FakeLocks struct {
	Held     bool
	Acquired int
	Released int
	// Waited records whether each attempt was willing to wait.
	Waited []bool
}

type fakeLock struct{ locks *FakeLocks }

func (l fakeLock) Extend(context.Context, time.Duration) error { return nil }
func (l fakeLock) Release(context.Context) error {
	l.locks.Released++
	return nil
}

func (f *FakeLocks) AcquireRotationLock(_ context.Context, _ uuid.UUID, _ time.Duration, wait bool) (service.RotationLock, error) {
	f.Waited = append(f.Waited, wait)
	if f.Held {
		return nil, errors.New("lock is held")
	}
	f.Acquired++
	return fakeLock{f}, nil
}

// FakeAudit records issued tokens.
type FakeAudit struct{ Issued []service.IssuedToken }

func (f *FakeAudit) RecordTokenIssued(_ context.Context, issued service.IssuedToken) error {
	f.Issued = append(f.Issued, issued)
	return nil
}
