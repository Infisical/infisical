package service

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"io"
	"log/slog"
	"strings"
	"testing"

	"github.com/infisical/api/internal/domain/platform/kmscore/models"
	kmscoretest "github.com/infisical/api/internal/domain/platform/kmscore/testing"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func fakeStores(fake *kmscoretest.Fake) Stores {
	return Stores{
		Keys: fake.Keys(), KeyVersions: fake.KeyVersions(), OrganizationKeys: fake.OrganizationKeys(),
		ProjectKeys: fake.ProjectKeys(), RootKeyConfigs: fake.RootKeyConfigs(), KekHistory: fake.KekHistory(),
		LegacyKeys: fake.LegacyKeys(), Locks: fake.Locks(),
	}
}

func randomEnvKey(t *testing.T) string {
	t.Helper()
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		t.Fatal(err)
	}
	return base64.StdEncoding.EncodeToString(raw)
}

func newLoader(fake *kmscoretest.Fake, env RootKeyEnv, hsm HSM) *RootKeyLoader {
	stores := fakeStores(fake)
	return NewRootKeyLoader(slog.New(slog.NewTextHandler(io.Discard, nil)), &RootKeyLoaderDeps{
		Tx: pgtx.NewInMemoryRunner(stores, fake.Snapshot), Stores: stores, Env: env, HSM: hsm,
	})
}

func softwareEnv(key string) RootKeyEnv {
	return RootKeyEnv{Keys: models.EncryptionKeyEnv{RootEncryptionKey: key}}
}

func TestRootKeyLoader_Load_BootstrapsANewInstance(t *testing.T) {
	ctx := t.Context()
	fake := kmscoretest.NewFake()
	loaded, err := newLoader(fake, softwareEnv(randomEnvKey(t)), nil).Load(ctx)
	if err != nil {
		t.Fatal(err)
	}

	active, _ := fake.RootKeyConfigs().FindByID(ctx, models.RootConfigID)
	if active == nil || *active.Strategy != models.RootKeyEncryptionStrategySoftware || active.KekLabel == nil {
		t.Fatalf("active config: %+v", active)
	}
	if fake.Locked[0] != "root-key" {
		t.Fatalf("the root key lock was not taken first: %v", fake.Locked)
	}
	history, _ := fake.KekHistory().FindCurrent(ctx)
	if history == nil || history.KekLabel != *active.KekLabel {
		t.Fatalf("history entry: %+v", history)
	}
	if legacy, _ := fake.LegacyKeys().Find(ctx); legacy == nil || loaded.LegacyKeys == nil || loaded.LegacyKeys.Current.RootEncryptionKey == "" {
		t.Fatalf("legacy key snapshot: stored=%+v loaded=%+v", legacy, loaded.LegacyKeys)
	}
}

func TestRootKeyLoader_Load_ReturnsTheSameKeyOnEveryBoot(t *testing.T) {
	ctx := t.Context()
	fake := kmscoretest.NewFake()
	env := softwareEnv(randomEnvKey(t))
	first, err := newLoader(fake, env, nil).Load(ctx)
	if err != nil {
		t.Fatal(err)
	}
	second, err := newLoader(fake, env, nil).Load(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if !first.RootKey.Equal(second.RootKey) {
		t.Fatal("the second boot resolved a different root key")
	}
	if configs, _ := fake.RootKeyConfigs().FindAll(ctx); len(configs) != 1 {
		t.Fatalf("root configs after two boots: %d", len(configs))
	}
	if n, _ := fake.KekHistory().Count(ctx); n != 1 {
		t.Fatalf("history entries after two boots: %d", n)
	}
}

func TestRootKeyLoader_Load_RefusesAnEncryptionKeyThatDoesNotOpenTheRootKey(t *testing.T) {
	ctx := t.Context()
	fake := kmscoretest.NewFake()
	if _, err := newLoader(fake, softwareEnv(randomEnvKey(t)), nil).Load(ctx); err != nil {
		t.Fatal(err)
	}
	before, _ := fake.RootKeyConfigs().FindByID(ctx, models.RootConfigID)
	known, _ := fake.KekHistory().FindCurrent(ctx)

	_, err := newLoader(fake, softwareEnv(randomEnvKey(t)), nil).Load(ctx)
	if err == nil {
		t.Fatal("a different encryption key must not boot")
	}
	want := "does not decrypt this database's root key. This database was last written with encryption key label(s): " + known.KekLabel + ". Set the matching key and restart."
	if !strings.Contains(err.Error(), want) {
		t.Fatalf("error %q does not contain %q", err.Error(), want)
	}
	after, _ := fake.RootKeyConfigs().FindByID(ctx, models.RootConfigID)
	if string(after.EncryptedRootKey) != string(before.EncryptedRootKey) || *after.KekLabel != *before.KekLabel {
		t.Fatal("a refused boot changed the root key config")
	}
	if n, _ := fake.KekHistory().Count(ctx); n != 1 {
		t.Fatalf("a refused boot wrote history: %d entries", n)
	}
}

func TestRootKeyLoader_Load_RefusesToBootWithoutAnEncryptionKey(t *testing.T) {
	ctx := t.Context()
	fake := kmscoretest.NewFake()
	if _, err := newLoader(fake, RootKeyEnv{}, nil).Load(ctx); err == nil {
		t.Fatal("boot without an encryption key or HSM must fail")
	}
	if configs, _ := fake.RootKeyConfigs().FindAll(ctx); len(configs) != 0 {
		t.Fatalf("a refused boot created %d root configs", len(configs))
	}
}

func TestRootKeyLoader_Load_SkipRotationStateWritesOnlyTheRootKey(t *testing.T) {
	ctx := t.Context()
	fake := kmscoretest.NewFake()
	loader := newLoader(fake, softwareEnv(randomEnvKey(t)), nil)
	loader.deps.SkipRotationState = true
	loaded, err := loader.Load(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if loaded.LegacyKeys != nil {
		t.Fatal("legacy keys loaded although rotation state is skipped")
	}
	if n, _ := fake.KekHistory().Count(ctx); n != 0 {
		t.Fatalf("history entries: %d", n)
	}
	if legacy, _ := fake.LegacyKeys().Find(ctx); legacy != nil {
		t.Fatal("legacy key snapshot written although rotation state is skipped")
	}
}

// fakeHSM wraps by XOR with a fixed byte: enough to tell wrapped from plain.
type fakeHSM struct {
	configured bool
	entitleErr error
	unwrapErr  error
}

func (h *fakeHSM) IsConfigured(context.Context) (bool, error) { return h.configured, nil }
func (h *fakeHSM) AssertEntitled() error                      { return h.entitleErr }
func (h *fakeHSM) RandomBytes(_ context.Context, length int) ([]byte, error) {
	out := make([]byte, length)
	_, err := rand.Read(out)
	return out, err
}
func (h *fakeHSM) xor(in []byte) []byte {
	out := make([]byte, len(in))
	for i, b := range in {
		out[i] = b ^ 0x5a
	}
	return out
}
func (h *fakeHSM) Wrap(_ context.Context, rootKey []byte) ([]byte, error) { return h.xor(rootKey), nil }
func (h *fakeHSM) Unwrap(_ context.Context, wrapped []byte) ([]byte, error) {
	if h.unwrapErr != nil {
		return nil, h.unwrapErr
	}
	return h.xor(wrapped), nil
}

func TestRootKeyLoader_Load_BootstrapsWithTheHSMWhenConfigured(t *testing.T) {
	ctx := t.Context()
	fake := kmscoretest.NewFake()
	hsm := &fakeHSM{configured: true}
	first, err := newLoader(fake, RootKeyEnv{HSMConfigured: true}, hsm).Load(ctx)
	if err != nil {
		t.Fatal(err)
	}
	active, _ := fake.RootKeyConfigs().FindByID(ctx, models.RootConfigID)
	if *active.Strategy != models.RootKeyEncryptionStrategyHSM {
		t.Fatalf("strategy: %s", *active.Strategy)
	}
	second, err := newLoader(fake, RootKeyEnv{HSMConfigured: true}, hsm).Load(ctx)
	if err != nil || !first.RootKey.Equal(second.RootKey) {
		t.Fatalf("second boot: %v", err)
	}
}

func TestRootKeyLoader_Load_HSMRootKeyRefusals(t *testing.T) {
	ctx := t.Context()
	fake := kmscoretest.NewFake()
	if _, err := newLoader(fake, RootKeyEnv{HSMConfigured: true}, &fakeHSM{configured: true}).Load(ctx); err != nil {
		t.Fatal(err)
	}

	_, err := newLoader(fake, softwareEnv(randomEnvKey(t)), nil).Load(ctx)
	if err == nil || !strings.Contains(err.Error(), "The root key is wrapped with an HSM, which requires the Infisical enterprise edition.") {
		t.Fatalf("without HSM support: %v", err)
	}

	notEntitled := errors.New("not entitled")
	if _, err := newLoader(fake, RootKeyEnv{HSMConfigured: true}, &fakeHSM{configured: true, entitleErr: notEntitled}).Load(ctx); !errors.Is(err, notEntitled) {
		t.Fatalf("without entitlement: %v", err)
	}

	_, err = newLoader(fake, RootKeyEnv{}, &fakeHSM{configured: false}).Load(ctx)
	if err == nil || !strings.Contains(err.Error(), "Unable to decrypt root KMS key. HSM service is inactive. Did you configure the HSM?") {
		t.Fatalf("with an inactive HSM: %v", err)
	}

	outage := errors.New("hsm outage")
	if _, err := newLoader(fake, RootKeyEnv{HSMConfigured: true}, &fakeHSM{configured: true, unwrapErr: outage}).Load(ctx); !errors.Is(err, outage) {
		t.Fatalf("with a failing HSM: %v", err)
	}
}
