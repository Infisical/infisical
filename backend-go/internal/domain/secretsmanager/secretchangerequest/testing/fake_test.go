package secretchangerequesttest_test

import (
	"testing"

	"github.com/google/uuid"

	secretchangerequesttest "github.com/infisical/api/internal/domain/secretsmanager/secretchangerequest/testing"
)

func TestFakeStore_Contract(t *testing.T) {
	fake := secretchangerequesttest.NewFakeStore()
	secretchangerequesttest.RunStoreContract(t, fake, secretchangerequesttest.Fixtures{
		ProjectID: uuid.NewString(),
		PolicyIDs: [2]string{uuid.NewString(), uuid.NewString()},
		UserIDs:   [2]string{uuid.NewString(), uuid.NewString()},
		Seed:      fake.Seed,
	})
}
