package service

import (
	"bytes"
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/kmscore/models"
	kmscoretest "github.com/infisical/api/internal/domain/platform/kmscore/testing"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type memoryCache struct {
	entries map[string]models.EncryptedDataKey
	evicted []string
}

func newMemoryCache() *memoryCache {
	return &memoryCache{entries: map[string]models.EncryptedDataKey{}}
}

func (c *memoryCache) Get(_ context.Context, projectID string) *models.EncryptedDataKey {
	if entry, ok := c.entries[projectID]; ok {
		return &entry
	}
	return nil
}
func (c *memoryCache) Set(_ context.Context, projectID string, key models.EncryptedDataKey) {
	c.entries[projectID] = key
}
func (c *memoryCache) Evict(_ context.Context, projectID string) error {
	delete(c.entries, projectID)
	c.evicted = append(c.evicted, projectID)
	return nil
}

type dataKeyFixture struct {
	fake    *kmscoretest.Fake
	cache   *memoryCache
	svc     *DataKeys
	orgID   uuid.UUID
	project string
}

func newDataKeyFixture(t *testing.T) *dataKeyFixture {
	t.Helper()
	rootKey, err := models.GenerateRootKey()
	if err != nil {
		t.Fatal(err)
	}
	fake := kmscoretest.NewFake()
	f := &dataKeyFixture{fake: fake, cache: newMemoryCache(), orgID: uuid.New(), project: uuid.NewString()}
	fake.AddOrganization(f.orgID, nil)
	fake.AddProject(f.project, f.orgID, "secret-manager")
	stores := fakeStores(fake)
	f.svc = NewDataKeys(slog.New(slog.NewTextHandler(io.Discard, nil)), &DataKeyDeps{
		Tx: pgtx.NewInMemoryRunner(stores, fake.Snapshot), Stores: stores, RootKey: rootKey, Cache: f.cache,
	})
	return f
}

func wantStatus(t *testing.T, err error, status int, message string) {
	t.Helper()
	var e *errutil.Error
	if !errors.As(err, &e) || e.Status != status || e.Message != message {
		t.Fatalf("got %v, want %d %q", err, status, message)
	}
}

func TestDataKeys_ProjectCipher_CreatesTheKeysOnceAndReusesThem(t *testing.T) {
	ctx := t.Context()
	f := newDataKeyFixture(t)
	first, err := f.svc.ProjectCipher(ctx, f.project)
	if err != nil {
		t.Fatal(err)
	}
	blob, err := first.Encrypt([]byte("hello"))
	if err != nil {
		t.Fatal(err)
	}
	stored, _ := f.fake.ProjectKeys().Find(ctx, f.project)
	if stored.KmsKeyID == nil || !stored.HasDataKey() {
		t.Fatalf("project key not stored: %+v", stored)
	}
	if cached := f.cache.Get(ctx, f.project); cached == nil || !bytes.Equal(cached.EncryptedDataKey, stored.EncryptedDataKey) {
		t.Fatal("the wrapped data key was not cached")
	}

	for _, name := range []string{"from the cache", "from the database"} {
		second, err := f.svc.ProjectCipher(ctx, f.project)
		if err != nil {
			t.Fatal(name, err)
		}
		plain, err := second.Decrypt(blob)
		if err != nil || string(plain) != "hello" {
			t.Fatalf("%s: %q %v", name, plain, err)
		}
		delete(f.cache.entries, f.project)
	}
	again, _ := f.fake.ProjectKeys().Find(ctx, f.project)
	if *again.KmsKeyID != *stored.KmsKeyID || !bytes.Equal(again.EncryptedDataKey, stored.EncryptedDataKey) {
		t.Fatal("a later call replaced the project's keys")
	}
}

func TestDataKeys_ProjectCipher_UnknownProject(t *testing.T) {
	f := newDataKeyFixture(t)
	missing := uuid.NewString()
	_, err := f.svc.ProjectCipher(t.Context(), missing)
	wantStatus(t, err, http.StatusNotFound, "Project with ID '"+missing+"' not found")
	if len(f.cache.entries) != 0 {
		t.Fatal("a failed lookup wrote the cache")
	}
}

func TestDataKeys_ProjectCipher_IgnoresACacheEntryThatDoesNotOpen(t *testing.T) {
	ctx := t.Context()
	f := newDataKeyFixture(t)
	cipher, err := f.svc.ProjectCipher(ctx, f.project)
	if err != nil {
		t.Fatal(err)
	}
	blob, _ := cipher.Encrypt([]byte("hello"))
	f.cache.Set(ctx, f.project, models.EncryptedDataKey{KmsKeyID: uuid.New(), EncryptedDataKey: []byte("junk"), OrgID: f.orgID})

	again, err := f.svc.ProjectCipher(ctx, f.project)
	if err != nil {
		t.Fatal(err)
	}
	if plain, err := again.Decrypt(blob); err != nil || string(plain) != "hello" {
		t.Fatalf("%q %v", plain, err)
	}
}

func TestDataKeys_OrganizationCipher_CreatesTheKeysOnce(t *testing.T) {
	ctx := t.Context()
	f := newDataKeyFixture(t)
	first, err := f.svc.OrganizationCipher(ctx, f.orgID)
	if err != nil {
		t.Fatal(err)
	}
	blob, _ := first.Encrypt([]byte("org"))
	second, err := f.svc.OrganizationCipher(ctx, f.orgID)
	if err != nil {
		t.Fatal(err)
	}
	if plain, err := second.Decrypt(blob); err != nil || string(plain) != "org" {
		t.Fatalf("%q %v", plain, err)
	}
	if want := []string{"kms-org-key:" + f.orgID.String(), "kms-org-data-key:" + f.orgID.String()}; len(f.fake.Locked) != 2 || f.fake.Locked[0] != want[0] || f.fake.Locked[1] != want[1] {
		t.Fatalf("locks taken: %v, want %v", f.fake.Locked, want)
	}

	missing := uuid.New()
	_, err = f.svc.OrganizationCipher(ctx, missing)
	wantStatus(t, err, http.StatusNotFound, "Organization with ID '"+missing.String()+"' not found")
}

func TestDataKeys_WrapKey_IsBoundToItsLabel(t *testing.T) {
	ctx := t.Context()
	f := newDataKeyFixture(t)
	key := bytes.Repeat([]byte{7}, 32)
	wrapped, err := f.svc.WrapKey(ctx, f.project, "relay", key)
	if err != nil {
		t.Fatal(err)
	}
	if got, err := f.svc.UnwrapKey(ctx, f.project, "relay", wrapped, 32); err != nil || !bytes.Equal(got, key) {
		t.Fatalf("unwrap: %x %v", got, err)
	}
	if got, err := f.svc.UnwrapKey(ctx, f.project, "other", wrapped, 32); err != nil || got != nil {
		t.Fatalf("another label opened the key: %x %v", got, err)
	}
}

func TestDataKeys_ProjectCertificateKmsKeyID_IsStable(t *testing.T) {
	ctx := t.Context()
	f := newDataKeyFixture(t)
	first, err := f.svc.ProjectCertificateKmsKeyID(ctx, f.project)
	if err != nil {
		t.Fatal(err)
	}
	second, err := f.svc.ProjectCertificateKmsKeyID(ctx, f.project)
	if err != nil || first != second {
		t.Fatalf("second call: %s %v, want %s", second, err, first)
	}
	smKey, err := f.svc.ProjectSecretManagerKmsKeyID(ctx, f.project)
	if err != nil || smKey == first {
		t.Fatalf("secret manager key: %s %v", smKey, err)
	}
}

func TestDataKeys_ProjectKeyBackup_RestoresTheSameDataKey(t *testing.T) {
	ctx := t.Context()
	f := newDataKeyFixture(t)
	cipher, err := f.svc.ProjectCipher(ctx, f.project)
	if err != nil {
		t.Fatal(err)
	}
	blob, _ := cipher.Encrypt([]byte("secret"))
	backup, err := f.svc.ProjectKeyBackup(ctx, f.project)
	if err != nil {
		t.Fatal(err)
	}
	before, _ := f.fake.ProjectKeys().Find(ctx, f.project)

	details, err := f.svc.LoadProjectKeyBackup(ctx, f.project, backup)
	if err != nil {
		t.Fatal(err)
	}
	after, _ := f.fake.ProjectKeys().Find(ctx, f.project)
	if *after.KmsKeyID != details.ID || *after.KmsKeyID == *before.KmsKeyID {
		t.Fatalf("project key after restore: %s, details %s, before %s", after.KmsKeyID, details.ID, before.KmsKeyID)
	}
	if len(f.cache.evicted) != 2 {
		t.Fatalf("restore evicted %d times, want before and after the write", len(f.cache.evicted))
	}
	restored, err := f.svc.ProjectCipher(ctx, f.project)
	if err != nil {
		t.Fatal(err)
	}
	if plain, err := restored.Decrypt(blob); err != nil || string(plain) != "secret" {
		t.Fatalf("%q %v", plain, err)
	}
}

func TestDataKeys_LoadProjectKeyBackup_RefusesAnotherProjectsBackup(t *testing.T) {
	ctx := t.Context()
	f := newDataKeyFixture(t)
	other := uuid.NewString()
	f.fake.AddProject(other, f.orgID, "secret-manager")
	if _, err := f.svc.ProjectCipher(ctx, f.project); err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.ProjectCipher(ctx, other); err != nil {
		t.Fatal(err)
	}
	backup, err := f.svc.ProjectKeyBackup(ctx, other)
	if err != nil {
		t.Fatal(err)
	}
	before, _ := f.fake.ProjectKeys().Find(ctx, f.project)
	evictions := len(f.cache.evicted)

	if _, err := f.svc.LoadProjectKeyBackup(ctx, f.project, backup); err == nil {
		t.Fatal("a backup of another project was restored")
	}
	after, _ := f.fake.ProjectKeys().Find(ctx, f.project)
	if *after.KmsKeyID != *before.KmsKeyID || !bytes.Equal(after.EncryptedDataKey, before.EncryptedDataKey) {
		t.Fatal("a refused restore changed the project's keys")
	}
	if len(f.cache.evicted) != evictions {
		t.Fatal("a refused restore evicted the cache")
	}
}

func TestDataKeys_UseInternalKms_KeepsAnInfisicalManagedKey(t *testing.T) {
	ctx := t.Context()
	f := newDataKeyFixture(t)
	keyID, err := f.svc.ProjectSecretManagerKmsKeyID(ctx, f.project)
	if err != nil {
		t.Fatal(err)
	}
	details, err := f.svc.UseInternalKms(ctx, f.project)
	if err != nil {
		t.Fatal(err)
	}
	if details.ID != keyID || details.IsExternal {
		t.Fatalf("details: %+v, want key %s", details, keyID)
	}
	if len(f.cache.evicted) != 0 {
		t.Fatal("a no-op switch evicted the cache")
	}
}

func TestDataKeys_UseExternalKms_Refusals(t *testing.T) {
	ctx := t.Context()
	f := newDataKeyFixture(t)
	if _, err := f.svc.ProjectCipher(ctx, f.project); err != nil {
		t.Fatal(err)
	}
	before, _ := f.fake.ProjectKeys().Find(ctx, f.project)

	missing := uuid.New()
	_, err := f.svc.UseExternalKms(ctx, f.project, missing)
	wantStatus(t, err, http.StatusNotFound, "KMS with ID '"+missing.String()+"' not found")

	otherOrg := uuid.New()
	f.fake.AddOrganization(otherOrg, nil)
	foreign, err := models.NewReservedKey(otherOrg, f.svc.deps.RootKey)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.fake.Keys().Insert(ctx, foreign); err != nil {
		t.Fatal(err)
	}
	_, err = f.svc.UseExternalKms(ctx, f.project, foreign.ID)
	wantStatus(t, err, http.StatusNotFound, "KMS ID does not belong in the organization.")

	after, _ := f.fake.ProjectKeys().Find(ctx, f.project)
	if *after.KmsKeyID != *before.KmsKeyID || !bytes.Equal(after.EncryptedDataKey, before.EncryptedDataKey) {
		t.Fatal("a refused switch changed the project's keys")
	}
}

func TestDataKeys_DeleteProjectKeys_KeepsKeysStillInUse(t *testing.T) {
	ctx := t.Context()
	f := newDataKeyFixture(t)
	inUse, err := f.svc.ProjectSecretManagerKmsKeyID(ctx, f.project)
	if err != nil {
		t.Fatal(err)
	}
	orphan, err := models.NewReservedKey(f.orgID, f.svc.deps.RootKey)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.fake.Keys().Insert(ctx, orphan); err != nil {
		t.Fatal(err)
	}
	if err := f.svc.DeleteProjectKeys(ctx, f.orgID, []uuid.UUID{inUse, orphan.ID, uuid.New()}); err != nil {
		t.Fatal(err)
	}
	if key, _ := f.fake.Keys().FindByID(ctx, inUse); key == nil {
		t.Fatal("a key the project still uses was deleted")
	}
	if key, _ := f.fake.Keys().FindByID(ctx, orphan.ID); key != nil {
		t.Fatal("an unused key was kept")
	}

	err = f.svc.DeleteProjectKeys(ctx, uuid.New(), []uuid.UUID{inUse})
	wantStatus(t, err, http.StatusNotFound, "KMS doesn't belong to organization")
}
