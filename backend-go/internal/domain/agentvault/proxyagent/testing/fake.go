// Package proxyagenttest holds an in-memory proxy agent store and the contract every store must meet.
package proxyagenttest

import (
	"context"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/agentvault/proxy/models"
	"github.com/infisical/api/internal/domain/agentvault/proxyagent/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// FakeStore is an in-memory store.Store; Put seeds the proxies it holds.
type FakeStore struct {
	mu   sync.Mutex
	rows map[uuid.UUID]models.Record
}

func NewFakeStore() *FakeStore { return &FakeStore{rows: map[uuid.UUID]models.Record{}} }

func (f *FakeStore) Put(rec models.Record) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.rows[rec.ID] = rec
}

func (f *FakeStore) Get(id uuid.UUID) (models.Record, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.rows[id]
	return rec, ok
}

func (f *FakeStore) Find(_ context.Context, id uuid.UUID, _ pgtx.ReadFrom) (*models.Proxy, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.rows[id]
	if !ok {
		return nil, nil //nolint:nilnil // absent row, see store.Store
	}
	return models.RestoreProxy(rec), nil
}

func (f *FakeStore) RecordHeartbeat(_ context.Context, id uuid.UUID, tokenVersion int, at time.Time) (*models.Proxy, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.rows[id]
	if !ok || rec.TokenVersion != tokenVersion {
		return nil, nil //nolint:nilnil // no row at that version, see store.Store
	}
	ttl := rec.PollInterval
	rec.Heartbeat, rec.HeartbeatTTL = &at, &ttl
	f.rows[id] = rec
	return models.RestoreProxy(rec), nil
}

func (f *FakeStore) StoreRootCaIfMissing(_ context.Context, id uuid.UUID, tokenVersion int, ca store.StoredRootCa) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.rows[id]
	if !ok || rec.TokenVersion != tokenVersion || rec.RootCaCertificate != nil {
		return false, nil
	}
	rec.RootCaCertificate, rec.EncryptedRootCaPrivateKey = &ca.Certificate, ca.EncryptedPrivateKey
	rec.RootCaFingerprint, rec.RootCaExpiresAt = &ca.Fingerprint, &ca.ExpiresAt
	f.rows[id] = rec
	return true, nil
}

func (f *FakeStore) RecordRootCaFingerprint(_ context.Context, id uuid.UUID, tokenVersion int, fingerprint string, expiresAt time.Time) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.rows[id]
	if !ok || rec.TokenVersion != tokenVersion {
		return false, nil
	}
	rec.RootCaFingerprint, rec.RootCaExpiresAt = &fingerprint, &expiresAt
	f.rows[id] = rec
	return true, nil
}
