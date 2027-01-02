package service

import (
	"context"
	"io"
	"log/slog"
	"strings"
	"testing"
	"time"

	"github.com/infisical/api/internal/domain/platform/kmscore/models"
	kmscoretest "github.com/infisical/api/internal/domain/platform/kmscore/testing"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type rootKeyInstance struct {
	fake *kmscoretest.Fake
	keys *RootKeys
	now  time.Time
}

// bootRootKeys boots an instance on envKey and returns its root key service.
func bootRootKeys(t *testing.T, fake *kmscoretest.Fake, envKey string) *rootKeyInstance {
	t.Helper()
	loaded, err := newLoader(fake, softwareEnv(envKey), nil).Load(t.Context())
	if err != nil {
		t.Fatalf("boot: %v", err)
	}
	in := &rootKeyInstance{fake: fake, now: time.Now()}
	stores := fakeStores(fake)
	in.keys = NewRootKeys(slog.New(slog.NewTextHandler(io.Discard, nil)), &RootKeyDeps{
		Tx: pgtx.NewInMemoryRunner(stores, fake.Snapshot), Stores: stores, RootKey: loaded.RootKey,
		Env: softwareEnv(envKey), RetentionDays: 7, Now: func() time.Time { return in.now },
	})
	return in
}

func ringOf(t *testing.T, fake *kmscoretest.Fake) *models.RootKeyRing {
	t.Helper()
	configs, err := fake.RootKeyConfigs().FindAll(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	return models.NewRootKeyRing(configs)
}

func wantErr(t *testing.T, err error, fragment string) {
	t.Helper()
	if err == nil || !strings.Contains(err.Error(), fragment) {
		t.Fatalf("got error %v, want one containing %q", err, fragment)
	}
}

func TestRootKeys_StageRotation_TakesEffectOnRestartWithTheNewKey(t *testing.T) {
	ctx := t.Context()
	fake := kmscoretest.NewFake()
	oldKey := randomEnvKey(t)
	in := bootRootKeys(t, fake, oldKey)
	cipherText, err := in.keys.Encrypt([]byte("before the rotation"))
	if err != nil {
		t.Fatal(err)
	}

	name := "  spring rotation "
	staged, err := in.keys.StageRotation(ctx, false, &name)
	if err != nil {
		t.Fatal(err)
	}
	if staged.Name == nil || *staged.Name != "spring rotation" || staged.RemovesExpiringKey != nil || staged.Key == "" {
		t.Fatalf("staged rotation: %+v", staged)
	}
	status, err := in.keys.Status(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if status.Staged == nil || status.Staged.Label == nil || *status.Staged.Label != staged.Label || status.Expiring != nil {
		t.Fatalf("status after staging: %+v", status)
	}

	// The old key still boots until an instance restarts on the new one.
	if _, err := newLoader(fake, softwareEnv(oldKey), nil).Load(ctx); err != nil {
		t.Fatalf("boot on the old key while a rotation is staged: %v", err)
	}
	if ringOf(t, fake).Staged() == nil {
		t.Fatal("booting on the old key applied the staged rotation")
	}

	rotated := bootRootKeys(t, fake, staged.Key)
	plain, err := rotated.keys.Decrypt(cipherText)
	if err != nil || string(plain) != "before the rotation" {
		t.Fatalf("the root key changed across the rotation: %q %v", plain, err)
	}
	status, err = rotated.keys.Status(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if status.Active.Label == nil || *status.Active.Label != staged.Label || status.Staged != nil || status.Expiring == nil {
		t.Fatalf("status after the restart: %+v", status)
	}
	if _, err := newLoader(fake, softwareEnv(oldKey), nil).Load(ctx); err != nil {
		t.Fatalf("the previous key must keep booting during retention: %v", err)
	}

	history, total, err := rotated.keys.ListRotations(ctx, 0, 10)
	if err != nil || total != 2 || len(history) != 2 {
		t.Fatalf("rotation history: %d entries, total %d, %v", len(history), total, err)
	}
}

func TestRootKeys_StageRotation_RefusesASecondStagedKeyUnlessReplacing(t *testing.T) {
	ctx := t.Context()
	fake := kmscoretest.NewFake()
	in := bootRootKeys(t, fake, randomEnvKey(t))
	first, err := in.keys.StageRotation(ctx, false, nil)
	if err != nil {
		t.Fatal(err)
	}

	if _, err := in.keys.StageRotation(ctx, false, nil); err == nil {
		t.Fatal("a second key was staged without replaceStaged")
	}
	if staged := ringOf(t, fake).Staged(); staged == nil || *staged.KekLabel != first.Label {
		t.Fatalf("the refused request changed the staged key: %+v", staged)
	}

	second, err := in.keys.StageRotation(ctx, true, nil)
	if err != nil {
		t.Fatal(err)
	}
	if staged := ringOf(t, fake).Staged(); staged == nil || *staged.KekLabel != second.Label || second.Label == first.Label {
		t.Fatalf("the staged key was not replaced: %+v", staged)
	}
}

func TestRootKeys_StageRotation_RefusesAnUnsafeName(t *testing.T) {
	in := bootRootKeys(t, kmscoretest.NewFake(), randomEnvKey(t))
	name := "bad\nname"
	if _, err := in.keys.StageRotation(t.Context(), false, &name); err == nil {
		t.Fatal("a name with a line break was accepted")
	}
	if ringOf(t, in.fake).Staged() != nil {
		t.Fatal("a refused request staged a key")
	}
}

func TestRootKeys_DiscardStagedKey(t *testing.T) {
	ctx := t.Context()
	in := bootRootKeys(t, kmscoretest.NewFake(), randomEnvKey(t))
	wantErr(t, in.keys.DiscardStagedKey(ctx, "anything"), "There is no staged encryption key to discard.")

	staged, err := in.keys.StageRotation(ctx, false, nil)
	if err != nil {
		t.Fatal(err)
	}
	wantErr(t, in.keys.DiscardStagedKey(ctx, "another-label"), "not 'another-label'")
	if ringOf(t, in.fake).Staged() == nil {
		t.Fatal("a refused discard removed the staged key")
	}

	if err := in.keys.DiscardStagedKey(ctx, staged.Label); err != nil {
		t.Fatal(err)
	}
	if ringOf(t, in.fake).Staged() != nil {
		t.Fatal("the staged key is still there")
	}
	if _, err := newLoader(in.fake, softwareEnv(staged.Key), nil).Load(ctx); err == nil {
		t.Fatal("an instance booted on a discarded key")
	}
}

// rotate stages a key and restarts on it.
func rotate(t *testing.T, in *rootKeyInstance) (*rootKeyInstance, string) {
	t.Helper()
	staged, err := in.keys.StageRotation(t.Context(), false, nil)
	if err != nil {
		t.Fatal(err)
	}
	retained := *ringOf(t, in.fake).Active().KekLabel
	return bootRootKeys(t, in.fake, staged.Key), retained
}

func TestRootKeys_RemoveExpiringKey(t *testing.T) {
	ctx := t.Context()
	oldKey := randomEnvKey(t)
	in := bootRootKeys(t, kmscoretest.NewFake(), oldKey)
	wantErr(t, in.keys.RemoveExpiringKey(ctx, "anything", false), "There is no previous encryption key to remove.")

	rotated, retainedLabel := rotate(t, in)
	wantErr(t, rotated.keys.RemoveExpiringKey(ctx, "another-label", false), "not 'another-label'")

	// An instance that just started on the old key blocks removal unless forced.
	if _, err := newLoader(in.fake, softwareEnv(oldKey), nil).Load(ctx); err != nil {
		t.Fatal(err)
	}
	wantErr(t, rotated.keys.RemoveExpiringKey(ctx, retainedLabel, false), "retry with force=true")
	if ringOf(t, in.fake).Retained() == nil {
		t.Fatal("a refused removal deleted the previous key")
	}

	if err := rotated.keys.RemoveExpiringKey(ctx, retainedLabel, true); err != nil {
		t.Fatal(err)
	}
	if ringOf(t, in.fake).Retained() != nil {
		t.Fatal("the previous key is still there")
	}
	if _, err := newLoader(in.fake, softwareEnv(oldKey), nil).Load(ctx); err == nil {
		t.Fatal("an instance booted on a removed key")
	}
	history, _, err := rotated.keys.ListRotations(ctx, 0, 10)
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range history {
		if entry.KekLabel == retainedLabel && entry.RetiredAt == nil {
			t.Fatal("the removed key's history entry was not retired")
		}
	}
}

func TestRootKeys_RemoveInactiveKeys_WaitsForTheRetentionWindow(t *testing.T) {
	ctx := t.Context()
	in := bootRootKeys(t, kmscoretest.NewFake(), randomEnvKey(t))
	rotated, _ := rotate(t, in)

	if err := rotated.keys.RemoveInactiveKeys(ctx); err != nil {
		t.Fatal(err)
	}
	if ringOf(t, in.fake).Retained() == nil {
		t.Fatal("the previous key was removed inside the retention window")
	}

	rotated.now = rotated.now.Add(8 * 24 * time.Hour)
	if err := rotated.keys.RemoveInactiveKeys(ctx); err != nil {
		t.Fatal(err)
	}
	if ringOf(t, in.fake).Retained() != nil {
		t.Fatal("the previous key outlived the retention window")
	}
}

func TestRootKeys_RenameKey(t *testing.T) {
	ctx := t.Context()
	in := bootRootKeys(t, kmscoretest.NewFake(), randomEnvKey(t))
	label := *ringOf(t, in.fake).Active().KekLabel

	name := "primary"
	if _, err := in.keys.RenameKey(ctx, "no-such-label", &name); err == nil || !strings.Contains(err.Error(), "Encryption key with label 'no-such-label' not found.") {
		t.Fatalf("renaming an unknown key: %v", err)
	}
	got, err := in.keys.RenameKey(ctx, label, &name)
	if err != nil || got == nil || *got != "primary" {
		t.Fatalf("rename: %v %v", got, err)
	}
	status, err := in.keys.Status(ctx)
	if err != nil || status.Active.Name == nil || *status.Active.Name != "primary" {
		t.Fatalf("status after the rename: %+v %v", status, err)
	}
	history, _, _ := in.keys.ListRotations(ctx, 0, 10)
	if len(history) != 1 || history[0].KekName == nil || *history[0].KekName != "primary" {
		t.Fatalf("history after the rename: %+v", history)
	}
}

func TestRootKeys_ListEncryptionStrategies(t *testing.T) {
	in := bootRootKeys(t, kmscoretest.NewFake(), randomEnvKey(t))
	options, err := in.keys.ListEncryptionStrategies(t.Context())
	if err != nil || len(options) != 1 || options[0].Strategy != models.RootKeyEncryptionStrategySoftware || !options[0].Enabled {
		t.Fatalf("strategies: %+v %v", options, err)
	}
	// Switching to the strategy already in use is a no-op.
	if err := in.keys.UpdateEncryptionStrategy(t.Context(), models.RootKeyEncryptionStrategySoftware); err != nil {
		t.Fatal(err)
	}
	wantErr(t, in.keys.UpdateEncryptionStrategy(context.Background(), models.RootKeyEncryptionStrategyHSM), "")
}
