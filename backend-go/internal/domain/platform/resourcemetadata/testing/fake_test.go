package resourcemetadatatest

import (
	"testing"

	"github.com/google/uuid"
)

// FakeFixtures seeds a FakeStore.
type FakeFixtures struct {
	Store   *FakeStore
	folders map[string]uuid.UUID
}

func (f *FakeFixtures) NewProject(*testing.T) (uuid.UUID, string) {
	return uuid.New(), "project-" + uuid.NewString()
}

func (f *FakeFixtures) NewSecret(_ *testing.T, seed SecretSeed) (uuid.UUID, uuid.UUID) {
	if seed.Environment == "" {
		seed.Environment = "dev"
	}
	if f.folders == nil {
		f.folders = map[string]uuid.UUID{}
	}
	folderKey := seed.ProjectID + "/" + seed.Environment
	if seed.Reserved {
		folderKey += "/reserved"
	}
	if _, ok := f.folders[folderKey]; !ok {
		f.folders[folderKey] = uuid.New()
	}
	secret := Secret{
		ID: uuid.New(), Key: seed.Key, OrgID: seed.OrgID, ProjectID: seed.ProjectID, Environment: seed.Environment,
		FolderID: f.folders[folderKey], Reserved: seed.Reserved, Personal: seed.Personal,
	}
	for _, slug := range seed.TagSlugs {
		secret.Tags = append(secret.Tags, storeTag(slug))
	}
	f.Store.AddSecret(secret)
	return secret.ID, secret.FolderID
}

func TestFakeStore_Contract(t *testing.T) {
	fake := NewFakeStore()
	RunStoreContract(t, fake, &FakeFixtures{Store: fake})
}
