// Package instanceconfigtest holds the in-memory instance configuration for unit tests and the
// contract every store.Store implementation must pass.
package instanceconfigtest

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"sync"
	"testing"
	"time"

	"github.com/infisical/api/internal/domain/platform/instanceconfig/models"
	"github.com/infisical/api/internal/domain/platform/instanceconfig/service"
	"github.com/infisical/api/internal/domain/platform/instanceconfig/store"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// FakeStore holds the single configuration row in memory.
type FakeStore struct {
	mu    sync.Mutex
	rec   *models.Record
	clock time.Time
}

func NewFakeStore() *FakeStore {
	return &FakeStore{clock: time.Date(2024, 1, 1, 0, 0, 0, 0, time.UTC)}
}

func (f *FakeStore) tick() time.Time {
	f.clock = f.clock.Add(time.Second)
	return f.clock
}

func (f *FakeStore) Find(context.Context, pgtx.ReadFrom) (*models.InstanceConfig, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.rec == nil {
		return nil, nil //nolint:nilnil // absent row is not an error, see store.Store
	}
	return models.Restore(*f.rec), nil
}

func (f *FakeStore) FindForUpdate(ctx context.Context) (*models.InstanceConfig, error) {
	return f.Find(ctx, pgtx.Primary)
}

func (f *FakeStore) CreateIfMissing(_ context.Context, config *models.InstanceConfig) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.rec != nil {
		return nil
	}
	rec := config.Record()
	rec.CreatedAt = f.tick()
	rec.UpdatedAt = rec.CreatedAt
	f.rec = &rec
	return nil
}

func (f *FakeStore) Save(_ context.Context, config *models.InstanceConfig) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.rec == nil {
		return nil
	}
	rec := config.Record()
	rec.InstanceID, rec.FipsEnabled, rec.CreatedAt = f.rec.InstanceID, f.rec.FipsEnabled, f.rec.CreatedAt
	rec.UpdatedAt = f.tick()
	f.rec = &rec
	return nil
}

// Snapshot captures the row and returns a function that puts it back, for pgtx.NewInMemoryRunner.
func (f *FakeStore) Snapshot() func() {
	f.mu.Lock()
	defer f.mu.Unlock()
	var saved *models.Record
	if f.rec != nil {
		copied := *f.rec
		saved = &copied
	}
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.rec = saved
	}
}

// FakeRootKey stands in for the KMS root key: it prefixes the plaintext so ciphertext differs from it.
type FakeRootKey struct{}

var fakeCipherPrefix = []byte("enc:")

func (FakeRootKey) EncryptWithRootKey(plaintext []byte) ([]byte, error) {
	return append(bytes.Clone(fakeCipherPrefix), plaintext...), nil
}

func (FakeRootKey) DecryptWithRootKey(ciphertext []byte) ([]byte, error) {
	plain, ok := bytes.CutPrefix(ciphertext, fakeCipherPrefix)
	if !ok {
		return nil, errors.New("not encrypted with the fake root key")
	}
	return bytes.Clone(plain), nil
}

// Build is the real service over in-memory stores. A second pod is a second NewService over the same
// Store and KeyStore.
type Build struct {
	Service  *service.Service
	Store    *FakeStore
	KeyStore keystore.KeyStore
}

// NewService returns the real service over an in-memory row, created as on first boot. Consumers use
// it instead of faking the service.
func NewService(t *testing.T, processEnv models.ProcessEnv) *Build {
	t.Helper()
	return NewServiceOver(t, NewFakeStore(), keystore.NewMemoryKeyStore(), processEnv)
}

func NewServiceOver(t *testing.T, fake *FakeStore, ks keystore.KeyStore, processEnv models.ProcessEnv) *Build {
	t.Helper()
	ctx := context.Background()
	svc := service.New(ctx, slog.New(slog.DiscardHandler), &service.Deps{
		Tx:         pgtx.NewInMemoryRunner(service.Stores{Config: fake}, fake.Snapshot),
		Store:      fake,
		Cache:      store.NewCache(ks),
		RootKey:    FakeRootKey{},
		ProcessEnv: processEnv,
	})
	if err := svc.EnsureCreated(ctx, false); err != nil {
		t.Fatalf("create instance config: %v", err)
	}
	return &Build{Service: svc, Store: fake, KeyStore: ks}
}
