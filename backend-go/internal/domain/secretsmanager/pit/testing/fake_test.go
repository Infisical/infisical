package pittest_test

import (
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/pit/models"
	pittest "github.com/infisical/api/internal/domain/secretsmanager/pit/testing"
)

type fakeFixtures struct{ store *pittest.FakeStore }

func (fakeFixtures) Folder(*testing.T) uuid.UUID { return uuid.New() }
func (f fakeFixtures) Commit(_ *testing.T, folderID uuid.UUID, spec pittest.CommitSpec) uuid.UUID {
	return f.store.Seed(folderID, spec)
}

func (f fakeFixtures) History(*testing.T) pittest.HistorySeed { return f.store.SeedHistory() }

func TestFakeStore_Contract(t *testing.T) {
	s := pittest.NewFakeStore()
	pittest.RunStoreContract(t, s, fakeFixtures{store: s})
}

func (f fakeFixtures) Versions(*testing.T) pittest.VersionSeed {
	projectID := uuid.NewString()
	seed := pittest.VersionSeed{ProjectID: projectID, FolderID: uuid.New(), SecretID: uuid.New(), UserID: uuid.New()}
	f.store.SeedSecret(models.Secret{ID: seed.SecretID, FolderID: seed.FolderID, ProjectID: &projectID, Type: "shared", Key: "DB_URL", TagSlugs: []string{"prod"}})
	base := time.Now()
	for v := 1; v <= 3; v++ {
		row := models.ListedVersion{}
		row.ID, row.SecretID, row.FolderID, row.Version, row.Key, row.Type = uuid.New(), seed.SecretID, seed.FolderID, v, "DB_URL", "shared"
		row.CreatedAt = base.Add(time.Duration(v) * time.Minute)
		if v == 2 {
			row.TagSlugs = []string{"prod"}
		}
		f.store.SeedVersionRow(row)
		seed.Versions = append(seed.Versions, row.ID)
	}
	replica := models.ListedVersion{}
	replica.ID, replica.SecretID, replica.FolderID, replica.Version, replica.Type = uuid.New(), uuid.New(), uuid.New(), 1, "shared"
	replica.ParentVersionID = &seed.Versions[0]
	f.store.SeedVersionRow(replica)
	seed.Replica = replica.ID
	return seed
}
