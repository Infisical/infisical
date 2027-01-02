package additionalprivilegetest

import (
	"github.com/google/uuid"
	"testing"

	"github.com/infisical/api/internal/domain/platform/additionalprivilege/models"
)

type fakeFixtures struct{ *FakeStore }

func (f fakeFixtures) CreateProjects(*testing.T) (uuid.UUID, uuid.UUID, string, string) {
	org, other := uuid.New(), uuid.New()
	f.SeedProject(org, "legacy", models.RestoreProject("first", "Legacy", "secret-manager", true, false))
	f.SeedProject(other, "legacy", models.RestoreProject("second", "Legacy", "secret-manager", false, true))
	return org, other, "first", "second"
}

func TestFakeStore(t *testing.T) {
	f := NewFakeStore()
	RunStoreContract(t, f, fakeFixtures{f})
}
