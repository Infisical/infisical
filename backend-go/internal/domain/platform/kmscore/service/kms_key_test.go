package service

import (
	"bytes"
	"io"
	"log/slog"
	"net/http"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/kmscore/models"
	kmscoretest "github.com/infisical/api/internal/domain/platform/kmscore/testing"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type kmsKeyFixture struct {
	fake    *kmscoretest.Fake
	svc     *KmsKeys
	orgID   uuid.UUID
	project string
}

func newKmsKeyFixture(t *testing.T) *kmsKeyFixture {
	t.Helper()
	rootKey, err := models.GenerateRootKey()
	if err != nil {
		t.Fatal(err)
	}
	fake := kmscoretest.NewFake()
	f := &kmsKeyFixture{fake: fake, orgID: uuid.New(), project: uuid.NewString()}
	fake.AddOrganization(f.orgID, nil)
	fake.AddProject(f.project, f.orgID, "kms")
	stores := fakeStores(fake)
	f.svc = NewKmsKeys(slog.New(slog.NewTextHandler(io.Discard, nil)), &KmsKeyDeps{
		Tx: pgtx.NewInMemoryRunner(stores, fake.Snapshot), Stores: stores, RootKey: rootKey,
	})
	return f
}

// generate creates a project key; like the KMS product, not reserved unless the test says so.
func (f *kmsKeyFixture) generate(t *testing.T, input GenerateKeyInput) *models.KmsKeyDetails {
	t.Helper()
	input.OrgID, input.ProjectID = f.orgID, &f.project
	if input.IsReserved == nil {
		no := false
		input.IsReserved = &no
	}
	details, err := f.svc.Generate(t.Context(), input)
	if err != nil {
		t.Fatal(err)
	}
	return details
}

func TestKmsKeys_Generate_DefaultsToAReservedAESKey(t *testing.T) {
	f := newKmsKeyFixture(t)
	details, err := f.svc.Generate(t.Context(), GenerateKeyInput{OrgID: f.orgID})
	if err != nil {
		t.Fatal(err)
	}
	if !details.IsReserved || !details.IsExportable || details.HasDeleteProtection || details.IsExternal ||
		details.EncryptionAlgorithm != models.AlgorithmAES256GCM || details.KeyUsage != models.KeyUsageEncryptDecrypt || details.Version != 1 {
		t.Fatalf("details: %+v", details)
	}
	if found, err := f.svc.Find(t.Context(), details.ID); err != nil || found == nil || found.Name != details.Name {
		t.Fatalf("stored key: %+v %v", found, err)
	}
}

func TestKmsKeys_Rotate_KeepsOldCiphertextReadable(t *testing.T) {
	ctx := t.Context()
	f := newKmsKeyFixture(t)
	key := f.generate(t, GenerateKeyInput{Name: "rotating"})
	old, err := f.svc.Encrypt(ctx, key.ID, []byte("before"))
	if err != nil {
		t.Fatal(err)
	}
	version, err := f.svc.Rotate(ctx, key.ID)
	if err != nil || version != 2 {
		t.Fatalf("rotate: version %d, %v", version, err)
	}
	fresh, err := f.svc.Encrypt(ctx, key.ID, []byte("after"))
	if err != nil {
		t.Fatal(err)
	}
	for want, blob := range map[string][]byte{"before": old, "after": fresh} {
		plain, err := f.svc.Decrypt(ctx, key.ID, blob)
		if err != nil || string(plain) != want {
			t.Fatalf("decrypt %q: %q %v", want, plain, err)
		}
	}
}

func TestKmsKeys_Rotate_Refusals(t *testing.T) {
	ctx := t.Context()
	f := newKmsKeyFixture(t)
	missing := uuid.New()
	_, err := f.svc.Rotate(ctx, missing)
	wantStatus(t, err, http.StatusNotFound, "KMS with ID '"+missing.String()+"' not found")

	disabled := true
	key := f.generate(t, GenerateKeyInput{})
	if _, err := f.svc.UpdateAttributes(ctx, key.ID, KeyAttributes{IsDisabled: &disabled}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.Rotate(ctx, key.ID); err == nil {
		t.Fatal("a disabled key was rotated")
	}
	yes := true
	reserved := f.generate(t, GenerateKeyInput{IsReserved: &yes})
	_, err = f.svc.Rotate(ctx, reserved.ID)
	wantStatus(t, err, http.StatusBadRequest, "Reserved Infisical-managed KMS keys cannot be rotated.")
	after, _ := f.svc.Find(ctx, key.ID)
	if after.Version != 1 {
		t.Fatalf("a refused rotation left version %d", after.Version)
	}
	internal, _ := f.fake.Keys().FindByID(ctx, key.ID)
	if archived, _ := f.fake.KeyVersions().ListByInternalKmsID(ctx, internal.Internal.ID); len(archived) != 0 {
		t.Fatalf("a refused rotation archived %d versions", len(archived))
	}
}

func TestKmsKeys_UpdateAttributes_ChangesOnlyWhatIsGiven(t *testing.T) {
	ctx := t.Context()
	f := newKmsKeyFixture(t)
	description := "first"
	key := f.generate(t, GenerateKeyInput{Name: "original", Description: &description})

	renamed := "renamed"
	updated, err := f.svc.UpdateAttributes(ctx, key.ID, KeyAttributes{Name: &renamed})
	if err != nil || updated.Name != "renamed" || updated.Description == nil || *updated.Description != "first" {
		t.Fatalf("rename: %+v %v", updated, err)
	}
	cleared, err := f.svc.UpdateAttributes(ctx, key.ID, KeyAttributes{SetDescription: true})
	if err != nil || cleared.Description != nil || cleared.Name != "renamed" {
		t.Fatalf("clear description: %+v %v", cleared, err)
	}

	missing := uuid.New()
	_, err = f.svc.UpdateAttributes(ctx, missing, KeyAttributes{Name: &renamed})
	wantStatus(t, err, http.StatusNotFound, "KMS with ID '"+missing.String()+"' not found")
}

func TestKmsKeys_Delete_LeavesAProtectedKey(t *testing.T) {
	ctx := t.Context()
	f := newKmsKeyFixture(t)
	protect := true
	protected := f.generate(t, GenerateKeyInput{HasDeleteProtection: &protect})
	plain := f.generate(t, GenerateKeyInput{})

	if details, err := f.svc.Delete(ctx, protected.ID); err != nil || details != nil {
		t.Fatalf("protected delete: %+v %v", details, err)
	}
	if found, _ := f.svc.Find(ctx, protected.ID); found == nil {
		t.Fatal("a protected key was deleted")
	}
	if details, err := f.svc.Delete(ctx, plain.ID); err != nil || details == nil || details.ID != plain.ID {
		t.Fatalf("delete: %+v %v", details, err)
	}
	if found, _ := f.svc.Find(ctx, plain.ID); found != nil {
		t.Fatal("the key was not deleted")
	}
	_, err := f.svc.Delete(ctx, plain.ID)
	wantStatus(t, err, http.StatusNotFound, "KMS with ID '"+plain.ID.String()+"' not found")
}

func TestKmsKeys_KeyMaterial_RefusesANonExportableKey(t *testing.T) {
	ctx := t.Context()
	f := newKmsKeyFixture(t)
	no := false
	sealed := f.generate(t, GenerateKeyInput{IsExportable: &no})
	open := f.generate(t, GenerateKeyInput{})

	if material, err := f.svc.KeyMaterial(ctx, open.ID); err != nil || len(material) != 32 {
		t.Fatalf("export: %d bytes, %v", len(material), err)
	}
	if _, err := f.svc.KeyMaterial(ctx, sealed.ID); err == nil {
		t.Fatal("a non-exportable key was exported")
	}
	if _, err := f.svc.BulkKeyMaterial(ctx, []uuid.UUID{open.ID, sealed.ID}); err == nil {
		t.Fatal("a bulk export included a non-exportable key")
	}
	exported, err := f.svc.BulkKeyMaterial(ctx, []uuid.UUID{open.ID, uuid.New()})
	if err != nil || len(exported) != 1 || exported[0].ID != open.ID {
		t.Fatalf("bulk export: %+v %v", exported, err)
	}
}

func TestKmsKeys_Import_UsesTheGivenMaterial(t *testing.T) {
	ctx := t.Context()
	f := newKmsKeyFixture(t)
	material := bytes.Repeat([]byte{9}, 32)
	key, err := f.svc.Import(ctx, ImportKeyInput{
		OrgID: f.orgID, ProjectID: f.project, Name: "imported", Key: material,
		Algorithm: models.AlgorithmAES256GCM, Usage: models.KeyUsageEncryptDecrypt,
	})
	if err != nil {
		t.Fatal(err)
	}
	if key.IsReserved {
		t.Fatal("an imported key was marked reserved")
	}
	exported, err := f.svc.KeyMaterial(ctx, key.ID)
	if err != nil || !bytes.Equal(exported, material) {
		t.Fatalf("exported %x, %v", exported, err)
	}
	if _, err := f.svc.Import(ctx, ImportKeyInput{
		OrgID: f.orgID, ProjectID: f.project, Key: []byte("short"),
		Algorithm: models.AlgorithmAES256GCM, Usage: models.KeyUsageEncryptDecrypt,
	}); err == nil {
		t.Fatal("material of the wrong size was imported")
	}
}

func TestKmsKeys_ListProjectKeys_PagesByName(t *testing.T) {
	ctx := t.Context()
	f := newKmsKeyFixture(t)
	for _, name := range []string{"bravo", "alpha", "charlie"} {
		f.generate(t, GenerateKeyInput{Name: name})
	}
	keys, total, err := f.svc.ListProjectKeys(ctx, ListProjectKeysInput{ProjectID: f.project, Limit: 2})
	if err != nil || total != 3 || len(keys) != 2 || keys[0].Name != "alpha" || keys[1].Name != "bravo" {
		t.Fatalf("page: total %d, %d keys, %v", total, len(keys), err)
	}
}
