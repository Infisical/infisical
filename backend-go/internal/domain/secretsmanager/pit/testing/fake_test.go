package pittest_test

import (
	"testing"

	"github.com/google/uuid"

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
