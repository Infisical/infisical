package kmiptest_test

import (
	"testing"

	"github.com/google/uuid"

	kmiptest "github.com/infisical/api/internal/domain/kms/kmip/testing"
)

func TestFakeStore_Contract(t *testing.T) {
	fake := kmiptest.NewFakeStore()
	kmiptest.RunStoreContract(t, fake, func(*testing.T) (string, uuid.UUID) {
		projectID, orgID := uuid.NewString(), uuid.New()
		fake.AddProject(projectID, orgID)
		return projectID, orgID
	})
}
