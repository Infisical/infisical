package kmscoretest

import (
	"bytes"
	"context"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/kmscore/models"
	"github.com/infisical/api/internal/domain/platform/kmscore/store"
)

// Stores are the stores under contract, all reading the same database.
type Stores struct {
	Keys             store.KeyStore
	KeyVersions      store.KeyVersionStore
	OrganizationKeys store.OrganizationKeyStore
	ProjectKeys      store.ProjectKeyStore
	RootKeyConfigs   store.RootKeyConfigStore
	KekHistory       store.KekHistoryStore
	LegacyKeys       store.LegacyKeyStore
}

// Fixtures create the rows KMS Core does not own. The root key tables must be empty when the contract starts.
type Fixtures struct {
	// NewOrg creates an organization; parent is nil for a root organization.
	NewOrg func(t *testing.T, parent *uuid.UUID) uuid.UUID
	// NewProject creates a secret-manager project.
	NewProject func(t *testing.T, orgID uuid.UUID) string
	// MarkProjectPendingDeletion schedules the project for deletion.
	MarkProjectPendingDeletion func(t *testing.T, projectID string)
}

func internalKey(orgID uuid.UUID, projectID *string, name string) *models.KmsKey {
	return &models.KmsKey{
		ID: uuid.New(), Name: name, OrgID: orgID, ProjectID: projectID, KeyUsage: models.KeyUsageEncryptDecrypt,
		Internal: &models.InternalKeyMaterial{ID: uuid.New(), EncryptedKey: []byte("wrapped-" + name), Algorithm: "aes-256-gcm", Version: 1},
	}
}

func externalKey(orgID uuid.UUID, name string) *models.KmsKey {
	return &models.KmsKey{
		ID: uuid.New(), Name: name, OrgID: orgID, KeyUsage: models.KeyUsageEncryptDecrypt,
		External: &models.ExternalKeyConfig{ID: uuid.New(), Provider: "aws", EncryptedProviderInputs: []byte("inputs-" + name), ProviderInputsVersion: 2},
	}
}

func mustInsert(ctx context.Context, t *testing.T, s store.KeyStore, keys ...*models.KmsKey) {
	t.Helper()
	for _, key := range keys {
		if err := s.Insert(ctx, key); err != nil {
			t.Fatalf("Insert(%s): %v", key.Name, err)
		}
	}
}

func keyNames(keys []*models.KmsKey) []string {
	names := make([]string, len(keys))
	for i, k := range keys {
		names[i] = k.Name
	}
	return names
}

func equalNames(got []*models.KmsKey, want ...string) bool {
	names := keyNames(got)
	if len(names) != len(want) {
		return false
	}
	for i := range want {
		if names[i] != want[i] {
			return false
		}
	}
	return true
}

// RunStoreContract is the behaviour every implementation of the KMS Core stores must have.
func RunStoreContract(t *testing.T, s Stores, fx Fixtures) {
	t.Helper()
	t.Run("keys", func(t *testing.T) { runKeyContract(t, s, fx) })
	t.Run("owner keys", func(t *testing.T) { runOwnerContract(t, s, fx) })
	t.Run("root key state", func(t *testing.T) { runRootContract(t, s) })
}

func runKeyContract(t *testing.T, s Stores, fx Fixtures) {
	ctx := t.Context()

	t.Run("insert then find an internal key with its material", func(t *testing.T) {
		org := fx.NewOrg(t, nil)
		project := fx.NewProject(t, org)
		key := internalKey(org, &project, "signing")
		description := "for tests"
		key.Description, key.IsExportable, key.KmipMetadata = &description, true, []byte(`{"a":1}`)
		mustInsert(ctx, t, s.Keys, key)

		got, err := s.Keys.FindByID(ctx, key.ID)
		if err != nil || got == nil {
			t.Fatalf("FindByID: %+v %v", got, err)
		}
		if got.Name != "signing" || got.OrgID != org || *got.ProjectID != project || *got.Description != description ||
			!got.IsExportable || got.IsDisabled || got.IsReserved || got.CreatedAt.IsZero() || got.External != nil {
			t.Fatalf("unexpected key: %+v", got)
		}
		if got.Internal == nil || got.Internal.ID != key.Internal.ID || got.Internal.Version != 1 ||
			got.Internal.Algorithm != "aes-256-gcm" || !bytes.Equal(got.Internal.EncryptedKey, key.Internal.EncryptedKey) {
			t.Fatalf("unexpected material: %+v", got.Internal)
		}
		locked, err := s.Keys.FindForUpdate(ctx, key.ID)
		if err != nil || locked == nil || locked.ID != key.ID {
			t.Fatalf("FindForUpdate: %+v %v", locked, err)
		}
	})

	t.Run("insert then find an external key with its provider configuration", func(t *testing.T) {
		org := fx.NewOrg(t, nil)
		key := externalKey(org, "aws-key")
		mustInsert(ctx, t, s.Keys, key)
		got, err := s.Keys.FindByID(ctx, key.ID)
		if err != nil || got == nil || got.Internal != nil || got.External == nil {
			t.Fatalf("FindByID: %+v %v", got, err)
		}
		if got.External.ID != key.External.ID || got.External.Provider != "aws" || got.External.ProviderInputsVersion != 2 ||
			!bytes.Equal(got.External.EncryptedProviderInputs, key.External.EncryptedProviderInputs) || got.ProjectID != nil {
			t.Fatalf("unexpected external config: %+v", got.External)
		}
	})

	t.Run("missing keys are nil without error", func(t *testing.T) {
		for name, find := range map[string]func(context.Context, uuid.UUID) (*models.KmsKey, error){
			"FindByID": s.Keys.FindByID, "FindForUpdate": s.Keys.FindForUpdate, "FindPublishedByID": s.Keys.FindPublishedByID,
		} {
			if got, err := find(ctx, uuid.New()); got != nil || err != nil {
				t.Fatalf("%s: %+v %v", name, got, err)
			}
		}
	})

	t.Run("find filters and returns oldest first", func(t *testing.T) {
		org, otherOrg := fx.NewOrg(t, nil), fx.NewOrg(t, nil)
		project := fx.NewProject(t, org)
		orgKey := internalKey(org, nil, "org-default")
		orgKey.IsReserved = true
		projectKey := internalKey(org, &project, "project-key")
		external := externalKey(org, "external")
		mustInsert(ctx, t, s.Keys, orgKey, projectKey, external, internalKey(otherOrg, nil, "elsewhere"))

		yes, no := true, false
		name := "project-key"
		usage := models.KeyUsageSignVerify
		cases := []struct {
			name   string
			filter store.KeyFilter
			want   []string
		}{
			{"by org", store.KeyFilter{OrgID: &org}, []string{"org-default", "project-key", "external"}},
			{"without project", store.KeyFilter{OrgID: &org, NoProject: true}, []string{"org-default", "external"}},
			{"by project", store.KeyFilter{ProjectID: &project}, []string{"project-key"}},
			{"by name", store.KeyFilter{OrgID: &org, Name: &name}, []string{"project-key"}},
			{"reserved", store.KeyFilter{OrgID: &org, IsReserved: &yes}, []string{"org-default"}},
			{"external", store.KeyFilter{OrgID: &org, IsExternal: &yes}, []string{"external"}},
			{"internal", store.KeyFilter{OrgID: &org, IsExternal: &no}, []string{"org-default", "project-key"}},
			{"by usage", store.KeyFilter{OrgID: &org, KeyUsage: &usage}, nil},
			{"by ids", store.KeyFilter{IDs: []uuid.UUID{external.ID, orgKey.ID}}, []string{"org-default", "external"}},
			{"by no ids", store.KeyFilter{IDs: []uuid.UUID{}}, nil},
		}
		for _, tc := range cases {
			got, err := s.Keys.Find(ctx, tc.filter)
			if err != nil || !equalNames(got, tc.want...) {
				t.Fatalf("%s: got %v, want %v (err %v)", tc.name, keyNames(got), tc.want, err)
			}
		}
	})

	t.Run("save writes the mutable fields and the rotated material", func(t *testing.T) {
		org := fx.NewOrg(t, nil)
		key := internalKey(org, nil, "before")
		mustInsert(ctx, t, s.Keys, key)
		key.Name, key.IsDisabled, key.HasDeleteProtection, key.IsPublicKeyPublished = "after", true, true, true
		key.Internal.EncryptedKey, key.Internal.Version = []byte("rotated"), 2
		if err := s.Keys.Save(ctx, key); err != nil {
			t.Fatal(err)
		}
		got, err := s.Keys.FindByID(ctx, key.ID)
		if err != nil || got.Name != "after" || !got.IsDisabled || !got.HasDeleteProtection || !got.IsPublicKeyPublished ||
			got.Internal.Version != 2 || string(got.Internal.EncryptedKey) != "rotated" {
			t.Fatalf("after save: %+v %+v %v", got, got.Internal, err)
		}

		external := externalKey(org, "ext")
		mustInsert(ctx, t, s.Keys, external)
		external.External.EncryptedProviderInputs, external.External.ProviderInputsVersion = []byte("new-inputs"), 3
		if err := s.Keys.Save(ctx, external); err != nil {
			t.Fatal(err)
		}
		got, err = s.Keys.FindByID(ctx, external.ID)
		if err != nil || string(got.External.EncryptedProviderInputs) != "new-inputs" || got.External.ProviderInputsVersion != 3 {
			t.Fatalf("after external save: %+v %v", got.External, err)
		}
	})

	t.Run("published keys are hidden once the project is pending deletion", func(t *testing.T) {
		org := fx.NewOrg(t, nil)
		project := fx.NewProject(t, org)
		published, private := internalKey(org, &project, "published"), internalKey(org, &project, "private")
		published.IsPublicKeyPublished = true
		mustInsert(ctx, t, s.Keys, published, private)
		if got, err := s.Keys.FindPublishedByID(ctx, published.ID); err != nil || got == nil || got.ID != published.ID {
			t.Fatalf("published: %+v %v", got, err)
		}
		if got, err := s.Keys.FindPublishedByID(ctx, private.ID); got != nil || err != nil {
			t.Fatalf("private: %+v %v", got, err)
		}
		fx.MarkProjectPendingDeletion(t, project)
		if got, err := s.Keys.FindPublishedByID(ctx, published.ID); got != nil || err != nil {
			t.Fatalf("pending deletion: %+v %v", got, err)
		}
	})

	t.Run("project key pages skip reserved keys and report the total", func(t *testing.T) {
		org := fx.NewOrg(t, nil)
		project := fx.NewProject(t, org)
		reserved := internalKey(org, &project, "reserved")
		reserved.IsReserved = true
		mustInsert(ctx, t, s.Keys, internalKey(org, &project, "bravo"), internalKey(org, &project, "alpha"),
			internalKey(org, &project, "charlie"), reserved)

		page, total, err := s.Keys.ListProjectKeys(ctx, store.KeyPageQuery{ProjectID: project, Limit: 2, OrderBy: "name"})
		if err != nil || total != 3 || !equalNames(page, "alpha", "bravo") {
			t.Fatalf("first page: %v total=%d err=%v", keyNames(page), total, err)
		}
		page, total, err = s.Keys.ListProjectKeys(ctx, store.KeyPageQuery{ProjectID: project, Limit: 2, Offset: 2, OrderBy: "name", Descending: true})
		if err != nil || total != 3 || !equalNames(page, "alpha") {
			t.Fatalf("descending page: %v total=%d err=%v", keyNames(page), total, err)
		}
		page, total, err = s.Keys.ListProjectKeys(ctx, store.KeyPageQuery{ProjectID: project, Limit: 2, Offset: 10, OrderBy: "name"})
		if err != nil || total != 3 || len(page) != 0 {
			t.Fatalf("page past the end: %v total=%d err=%v", keyNames(page), total, err)
		}
		page, total, err = s.Keys.ListProjectKeys(ctx, store.KeyPageQuery{ProjectID: project, OrderBy: "createdAt", Search: "A"})
		if err != nil || total != 3 || !equalNames(page, "bravo", "alpha", "charlie") {
			t.Fatalf("search: %v total=%d err=%v", keyNames(page), total, err)
		}
		page, total, err = s.Keys.ListProjectKeys(ctx, store.KeyPageQuery{ProjectID: project, Search: "100%"})
		if err != nil || total != 0 || len(page) != 0 {
			t.Fatalf("search with wildcard characters: %v total=%d err=%v", keyNames(page), total, err)
		}
	})

	t.Run("counts", func(t *testing.T) {
		root := fx.NewOrg(t, nil)
		sub := fx.NewOrg(t, &root)
		unrelated := fx.NewOrg(t, nil)
		project, doomed := fx.NewProject(t, root), fx.NewProject(t, root)
		mustInsert(ctx, t, s.Keys, internalKey(root, &project, "one"), internalKey(root, &project, "two"),
			internalKey(root, &doomed, "doomed"), externalKey(root, "root-ext"), externalKey(sub, "sub-ext"), externalKey(unrelated, "other-ext"))
		fx.MarkProjectPendingDeletion(t, doomed)

		if n, err := s.Keys.CountProjectKeysInOrg(ctx, root, "secret-manager"); err != nil || n != 2 {
			t.Fatalf("CountProjectKeysInOrg: %d %v", n, err)
		}
		if n, err := s.Keys.CountProjectKeysInOrg(ctx, root, "kms"); err != nil || n != 0 {
			t.Fatalf("CountProjectKeysInOrg(other type): %d %v", n, err)
		}
		for _, org := range []uuid.UUID{root, sub} {
			if n, err := s.Keys.CountExternalInOrgTree(ctx, org); err != nil || n != 2 {
				t.Fatalf("CountExternalInOrgTree(%s): %d %v", org, n, err)
			}
		}
	})

	t.Run("delete removes the key, its material and its versions", func(t *testing.T) {
		org := fx.NewOrg(t, nil)
		a, b, c := internalKey(org, nil, "a"), internalKey(org, nil, "b"), internalKey(org, nil, "c")
		mustInsert(ctx, t, s.Keys, a, b, c)
		archived := &models.KeyVersion{ID: uuid.New(), InternalKmsID: a.Internal.ID, EncryptedKey: []byte("old"), Version: 1}
		if err := s.KeyVersions.Insert(ctx, archived); err != nil {
			t.Fatal(err)
		}
		versions, err := s.KeyVersions.ListByInternalKmsID(ctx, a.Internal.ID)
		if err != nil || len(versions) != 1 || versions[0].ID != archived.ID || versions[0].Version != 1 || string(versions[0].EncryptedKey) != "old" {
			t.Fatalf("versions: %+v %v", versions, err)
		}

		if err := s.Keys.Delete(ctx, a.ID); err != nil {
			t.Fatal(err)
		}
		if got, err := s.Keys.FindByID(ctx, a.ID); got != nil || err != nil {
			t.Fatalf("deleted key: %+v %v", got, err)
		}
		if versions, err := s.KeyVersions.ListByInternalKmsID(ctx, a.Internal.ID); err != nil || len(versions) != 0 {
			t.Fatalf("versions after delete: %+v %v", versions, err)
		}
		if n, err := s.Keys.DeleteMany(ctx, []uuid.UUID{b.ID, c.ID, uuid.New()}); err != nil || n != 2 {
			t.Fatalf("DeleteMany: %d %v", n, err)
		}
		if n, err := s.Keys.DeleteMany(ctx, nil); err != nil || n != 0 {
			t.Fatalf("DeleteMany(nil): %d %v", n, err)
		}
	})
}

func runOwnerContract(t *testing.T, s Stores, fx Fixtures) {
	ctx := t.Context()

	t.Run("an organization claims its key and data key once", func(t *testing.T) {
		org := fx.NewOrg(t, nil)
		first, second := internalKey(org, nil, "first"), internalKey(org, nil, "second")
		mustInsert(ctx, t, s.Keys, first, second)

		key, err := s.OrganizationKeys.Find(ctx, org)
		if err != nil || key == nil || key.OrgID != org || key.KmsKeyID != nil || key.EncryptedDataKey != nil {
			t.Fatalf("Find: %+v %v", key, err)
		}
		if _, err := s.OrganizationKeys.ClaimKmsKey(ctx, key); err == nil {
			t.Fatal("claiming without a key must fail")
		}
		key.KmsKeyID, key.EncryptedDataKey = &first.ID, []byte("data-key")
		if won, err := s.OrganizationKeys.ClaimKmsKey(ctx, key); err != nil || !won {
			t.Fatalf("ClaimKmsKey: %v %v", won, err)
		}
		if won, err := s.OrganizationKeys.ClaimDataKey(ctx, key); err != nil || !won {
			t.Fatalf("ClaimDataKey: %v %v", won, err)
		}

		loser := &models.OrganizationKey{OrgID: org, KmsKeyID: &second.ID, EncryptedDataKey: []byte("other")}
		if won, err := s.OrganizationKeys.ClaimKmsKey(ctx, loser); err != nil || won {
			t.Fatalf("second ClaimKmsKey: %v %v", won, err)
		}
		if won, err := s.OrganizationKeys.ClaimDataKey(ctx, loser); err != nil || won {
			t.Fatalf("second ClaimDataKey: %v %v", won, err)
		}
		stored, err := s.OrganizationKeys.Find(ctx, org)
		if err != nil || *stored.KmsKeyID != first.ID || string(stored.EncryptedDataKey) != "data-key" {
			t.Fatalf("after losing claim: %+v %v", stored, err)
		}

		if ok, err := s.OrganizationKeys.ReferencesKey(ctx, first.ID); err != nil || !ok {
			t.Fatalf("ReferencesKey(first): %v %v", ok, err)
		}
		if ok, err := s.OrganizationKeys.ReferencesKey(ctx, second.ID); err != nil || ok {
			t.Fatalf("ReferencesKey(second): %v %v", ok, err)
		}
	})

	t.Run("unknown organizations", func(t *testing.T) {
		org := fx.NewOrg(t, nil)
		if got, err := s.OrganizationKeys.Find(ctx, uuid.New()); got != nil || err != nil {
			t.Fatalf("Find: %+v %v", got, err)
		}
		for id, want := range map[string]bool{org.String(): true, uuid.NewString(): false, "not-a-uuid": false} {
			if got, err := s.OrganizationKeys.IsOrganization(ctx, id); err != nil || got != want {
				t.Fatalf("IsOrganization(%s): %v %v", id, got, err)
			}
		}
	})

	t.Run("a project claims its keys once and switches only from the expected key", func(t *testing.T) {
		org := fx.NewOrg(t, nil)
		project := fx.NewProject(t, org)
		first, second, cert := internalKey(org, &project, "first"), internalKey(org, &project, "second"), internalKey(org, &project, "cert")
		mustInsert(ctx, t, s.Keys, first, second, cert)

		key, err := s.ProjectKeys.Find(ctx, project)
		if err != nil || key == nil || key.ProjectID != project || key.OrgID != org || key.KmsKeyID != nil ||
			key.EncryptedDataKey != nil || key.CertificateKmsKeyID != nil {
			t.Fatalf("Find: %+v %v", key, err)
		}
		key.KmsKeyID, key.EncryptedDataKey, key.CertificateKmsKeyID = &first.ID, []byte("data-key"), &cert.ID
		for name, claim := range map[string]func(context.Context, *models.ProjectKey) (bool, error){
			"ClaimKmsKey": s.ProjectKeys.ClaimKmsKey, "ClaimDataKey": s.ProjectKeys.ClaimDataKey, "ClaimCertificateKey": s.ProjectKeys.ClaimCertificateKey,
		} {
			if _, err := claim(ctx, &models.ProjectKey{ProjectID: project, OrgID: org}); err == nil {
				t.Fatalf("%s without a value must fail", name)
			}
			if won, err := claim(ctx, key); err != nil || !won {
				t.Fatalf("%s: %v %v", name, won, err)
			}
			if won, err := claim(ctx, &models.ProjectKey{ProjectID: project, OrgID: org, KmsKeyID: &second.ID, EncryptedDataKey: []byte("other"), CertificateKmsKeyID: &second.ID}); err != nil || won {
				t.Fatalf("second %s: %v %v", name, won, err)
			}
		}

		dataKeys, err := s.ProjectKeys.FindWrappedDataKeys(ctx, first.ID)
		if err != nil || len(dataKeys) != 1 || string(dataKeys[0]) != "data-key" {
			t.Fatalf("FindWrappedDataKeys: %q %v", dataKeys, err)
		}
		for id, want := range map[uuid.UUID]bool{first.ID: true, cert.ID: true, second.ID: false} {
			if ok, err := s.ProjectKeys.ReferencesKey(ctx, id); err != nil || ok != want {
				t.Fatalf("ReferencesKey(%s): %v %v", id, ok, err)
			}
		}

		switched := &models.ProjectKey{ProjectID: project, OrgID: org, KmsKeyID: &second.ID, EncryptedDataKey: []byte("rewrapped")}
		if ok, err := s.ProjectKeys.SwitchKey(ctx, switched, second.ID); err != nil || ok {
			t.Fatalf("SwitchKey from the wrong key: %v %v", ok, err)
		}
		if stored, _ := s.ProjectKeys.Find(ctx, project); *stored.KmsKeyID != first.ID || string(stored.EncryptedDataKey) != "data-key" {
			t.Fatalf("a refused switch changed the project: %+v", stored)
		}
		if ok, err := s.ProjectKeys.SwitchKey(ctx, switched, first.ID); err != nil || !ok {
			t.Fatalf("SwitchKey: %v %v", ok, err)
		}
		stored, err := s.ProjectKeys.Find(ctx, project)
		if err != nil || *stored.KmsKeyID != second.ID || string(stored.EncryptedDataKey) != "rewrapped" || *stored.CertificateKmsKeyID != cert.ID {
			t.Fatalf("after switch: %+v %v", stored, err)
		}

		stored.KmsKeyID, stored.EncryptedDataKey = &first.ID, []byte("restored")
		if err := s.ProjectKeys.Save(ctx, stored); err != nil {
			t.Fatal(err)
		}
		if saved, err := s.ProjectKeys.Find(ctx, project); err != nil || *saved.KmsKeyID != first.ID || string(saved.EncryptedDataKey) != "restored" {
			t.Fatalf("after save: %+v %v", saved, err)
		}
	})

	t.Run("a project pending deletion has no key but still names its organization", func(t *testing.T) {
		org := fx.NewOrg(t, nil)
		project := fx.NewProject(t, org)
		fx.MarkProjectPendingDeletion(t, project)
		if got, err := s.ProjectKeys.Find(ctx, project); got != nil || err != nil {
			t.Fatalf("Find: %+v %v", got, err)
		}
		if got, err := s.ProjectKeys.FindOrgIDIncludingPendingDeletion(ctx, project); err != nil || got != org.String() {
			t.Fatalf("FindOrgIDIncludingPendingDeletion: %q %v", got, err)
		}
		if got, err := s.ProjectKeys.FindOrgIDIncludingPendingDeletion(ctx, "missing-project"); err != nil || got != "" {
			t.Fatalf("FindOrgIDIncludingPendingDeletion(missing): %q %v", got, err)
		}
		if got, err := s.ProjectKeys.Find(ctx, "missing-project"); got != nil || err != nil {
			t.Fatalf("Find(missing): %+v %v", got, err)
		}
	})
}

func runRootContract(t *testing.T, s Stores) {
	ctx := t.Context()
	at := func(day int) *time.Time {
		ts := time.Date(2025, 3, day, 12, 0, 0, 0, time.UTC)
		return &ts
	}
	strategy := models.RootKeyEncryptionStrategySoftware
	label, name := "a1b2c3d4", "primary"

	t.Run("root key configs", func(t *testing.T) {
		if got, err := s.RootKeyConfigs.FindByID(ctx, models.RootConfigID); got != nil || err != nil {
			t.Fatalf("FindByID on an empty table: %+v %v", got, err)
		}
		active := &models.RootKeyConfig{ID: models.RootConfigID, EncryptedRootKey: []byte("active"), Strategy: &strategy, KekLabel: &label, ActivatedAt: at(1)}
		staged := &models.RootKeyConfig{ID: uuid.New(), EncryptedRootKey: []byte("staged"), Strategy: &strategy}
		retained := &models.RootKeyConfig{ID: uuid.New(), EncryptedRootKey: []byte("retained"), Strategy: &strategy, ActivatedAt: at(1), SupersededAt: at(2)}
		for _, c := range []*models.RootKeyConfig{active, staged, retained} {
			if err := s.RootKeyConfigs.Insert(ctx, c); err != nil {
				t.Fatalf("Insert: %v", err)
			}
		}
		if err := s.RootKeyConfigs.Insert(ctx, active); err == nil {
			t.Fatal("a second active config must be refused")
		}

		got, err := s.RootKeyConfigs.FindByID(ctx, models.RootConfigID)
		if err != nil || got == nil || string(got.EncryptedRootKey) != "active" || *got.Strategy != strategy || *got.KekLabel != label ||
			got.KekName != nil || !got.ActivatedAt.Equal(*at(1)) || got.SupersededAt != nil || got.LastResolvedAt != nil || got.CreatedAt.IsZero() {
			t.Fatalf("FindByID: %+v %v", got, err)
		}
		if all, err := s.RootKeyConfigs.FindAll(ctx); err != nil || len(all) != 3 {
			t.Fatalf("FindAll: %d %v", len(all), err)
		}

		got.EncryptedRootKey, got.KekName, got.LastResolvedAt = []byte("rewrapped"), &name, at(3)
		if err := s.RootKeyConfigs.Save(ctx, got); err != nil {
			t.Fatal(err)
		}
		saved, err := s.RootKeyConfigs.FindByID(ctx, models.RootConfigID)
		if err != nil || string(saved.EncryptedRootKey) != "rewrapped" || *saved.KekName != name || !saved.LastResolvedAt.Equal(*at(3)) {
			t.Fatalf("after save: %+v %v", saved, err)
		}

		if err := s.RootKeyConfigs.DeleteAllStaged(ctx); err != nil {
			t.Fatal(err)
		}
		if gone, err := s.RootKeyConfigs.FindByID(ctx, staged.ID); gone != nil || err != nil {
			t.Fatalf("staged after DeleteAllStaged: %+v %v", gone, err)
		}
		if all, err := s.RootKeyConfigs.FindAll(ctx); err != nil || len(all) != 2 {
			t.Fatalf("FindAll after DeleteAllStaged: %d %v", len(all), err)
		}
		if deleted, err := s.RootKeyConfigs.Delete(ctx, retained.ID); err != nil || !deleted {
			t.Fatalf("Delete: %v %v", deleted, err)
		}
		if deleted, err := s.RootKeyConfigs.Delete(ctx, retained.ID); err != nil || deleted {
			t.Fatalf("second Delete: %v %v", deleted, err)
		}
	})

	t.Run("KEK history", func(t *testing.T) {
		if got, err := s.KekHistory.FindCurrent(ctx); got != nil || err != nil {
			t.Fatalf("FindCurrent on an empty table: %+v %v", got, err)
		}
		old := &models.KekHistoryEntry{ID: uuid.New(), KekLabel: "old00001", ActivatedAt: *at(1)}
		current := &models.KekHistoryEntry{ID: uuid.New(), KekLabel: "new00002", KekName: &name, ActivatedAt: *at(5)}
		for _, e := range []*models.KekHistoryEntry{old, current} {
			if err := s.KekHistory.Insert(ctx, e); err != nil {
				t.Fatalf("Insert: %v", err)
			}
		}
		old.SupersededAt = at(5)
		if err := s.KekHistory.Save(ctx, old); err != nil {
			t.Fatal(err)
		}

		if n, err := s.KekHistory.Count(ctx); err != nil || n != 2 {
			t.Fatalf("Count: %d %v", n, err)
		}
		page, err := s.KekHistory.FindPage(ctx, 0, 10)
		if err != nil || len(page) != 2 || page[0].ID != current.ID || page[1].ID != old.ID || !page[1].SupersededAt.Equal(*at(5)) {
			t.Fatalf("FindPage: %+v %v", page, err)
		}
		if page, err := s.KekHistory.FindPage(ctx, 1, 10); err != nil || len(page) != 1 || page[0].ID != old.ID {
			t.Fatalf("FindPage(offset 1): %+v %v", page, err)
		}
		if got, err := s.KekHistory.FindCurrent(ctx); err != nil || got == nil || got.ID != current.ID || *got.KekName != name {
			t.Fatalf("FindCurrent: %+v %v", got, err)
		}

		old.RetiredAt = at(6)
		if err := s.KekHistory.Save(ctx, old); err != nil {
			t.Fatal(err)
		}
		if got, err := s.KekHistory.FindActiveByLabel(ctx, "old00001"); got != nil || err != nil {
			t.Fatalf("FindActiveByLabel(retired): %+v %v", got, err)
		}
		if got, err := s.KekHistory.FindActiveByLabel(ctx, "new00002"); err != nil || got == nil || got.ID != current.ID {
			t.Fatalf("FindActiveByLabel: %+v %v", got, err)
		}

		if n, err := s.KekHistory.UpdateNameByLabel(ctx, "new00002", nil); err != nil || n != 1 {
			t.Fatalf("UpdateNameByLabel: %d %v", n, err)
		}
		if got, _ := s.KekHistory.FindCurrent(ctx); got.KekName != nil {
			t.Fatalf("name not cleared: %+v", got)
		}
		if n, err := s.KekHistory.UpdateNameByLabel(ctx, "unknown0", &name); err != nil || n != 0 {
			t.Fatalf("UpdateNameByLabel(unknown): %d %v", n, err)
		}
	})

	t.Run("the legacy key is written once", func(t *testing.T) {
		if got, err := s.LegacyKeys.Find(ctx); got != nil || err != nil {
			t.Fatalf("Find on an empty table: %+v %v", got, err)
		}
		first := &models.LegacyEncryptionKey{ID: models.LegacyEncryptionKeyID, EncryptedKeySnapshot: []byte("first")}
		second := &models.LegacyEncryptionKey{ID: models.LegacyEncryptionKeyID, EncryptedKeySnapshot: []byte("second")}
		for _, key := range []*models.LegacyEncryptionKey{first, second} {
			if err := s.LegacyKeys.Insert(ctx, key); err != nil {
				t.Fatalf("Insert: %v", err)
			}
		}
		got, err := s.LegacyKeys.Find(ctx)
		if err != nil || got == nil || got.ID != models.LegacyEncryptionKeyID || string(got.EncryptedKeySnapshot) != "first" {
			t.Fatalf("Find: %+v %v", got, err)
		}
	})
}

func storeFilterForOrg(orgID uuid.UUID) store.KeyFilter { return store.KeyFilter{OrgID: &orgID} }
