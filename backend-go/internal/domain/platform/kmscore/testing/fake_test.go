package kmscoretest

import (
	"testing"

	"github.com/google/uuid"
)

func TestFake_Contract(t *testing.T) {
	fake := NewFake()
	RunStoreContract(t, Stores{
		Keys: fake.Keys(), KeyVersions: fake.KeyVersions(), OrganizationKeys: fake.OrganizationKeys(),
		ProjectKeys: fake.ProjectKeys(), RootKeyConfigs: fake.RootKeyConfigs(), KekHistory: fake.KekHistory(), LegacyKeys: fake.LegacyKeys(),
	}, Fixtures{
		NewOrg: func(_ *testing.T, parent *uuid.UUID) uuid.UUID {
			id := uuid.New()
			fake.AddOrganization(id, parent)
			return id
		},
		NewProject: func(_ *testing.T, orgID uuid.UUID) string {
			id := uuid.NewString()
			fake.AddProject(id, orgID, "secret-manager")
			return id
		},
		MarkProjectPendingDeletion: func(_ *testing.T, projectID string) { fake.MarkProjectPendingDeletion(projectID) },
	})
}

func TestFake_SnapshotRestoresState(t *testing.T) {
	fake := NewFake()
	org := uuid.New()
	fake.AddOrganization(org, nil)
	kept := internalKey(org, nil, "kept")
	mustInsert(t.Context(), t, fake.Keys(), kept)

	restore := fake.Snapshot()
	mustInsert(t.Context(), t, fake.Keys(), internalKey(org, nil, "rolled-back"))
	if err := fake.Keys().Delete(t.Context(), kept.ID); err != nil {
		t.Fatal(err)
	}
	restore()

	keys, err := fake.Keys().Find(t.Context(), storeFilterForOrg(org))
	if err != nil || !equalNames(keys, "kept") {
		t.Fatalf("after restore: %v %v", keyNames(keys), err)
	}
}
