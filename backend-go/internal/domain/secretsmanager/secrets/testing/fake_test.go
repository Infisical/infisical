package secretstest_test

import (
	"testing"

	"github.com/google/uuid"

	secretstest "github.com/infisical/api/internal/domain/secretsmanager/secrets/testing"
)

func TestFakeStore_Contract(t *testing.T) {
	secretstest.RunStoreContract(t, secretstest.NewFakeStore(), func(*testing.T) secretstest.Folder {
		return secretstest.Folder{ID: uuid.New(), TagIDs: []uuid.UUID{uuid.New(), uuid.New()}, UserID: uuid.New()}
	})
}
