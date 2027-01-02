package approvalconfigtest_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/approvalconfig/models"
	approvalconfigtest "github.com/infisical/api/internal/domain/pam/approvalconfig/testing"
)

type fakeFixtures struct{ store *approvalconfigtest.FakeStore }

func (fakeFixtures) NewFolder(*testing.T) uuid.UUID { return uuid.New() }

func (f fakeFixtures) AddConfig(_ *testing.T, folderID uuid.UUID, channels []models.NotificationChannel, events []models.NotificationEvent) uuid.UUID {
	return f.store.Add(folderID, uuid.New(), channels, events)
}

func TestFakeStoreContract(t *testing.T) {
	s := approvalconfigtest.NewFakeStore()
	approvalconfigtest.RunStoreContract(t, s, fakeFixtures{store: s})
}
