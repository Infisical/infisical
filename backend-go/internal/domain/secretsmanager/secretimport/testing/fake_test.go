package secretimporttest_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretimport/store"
	secretimporttest "github.com/infisical/api/internal/domain/secretsmanager/secretimport/testing"
)

func TestFakeStore_Contract(t *testing.T) {
	fake := secretimporttest.NewFakeStore()
	secretimporttest.RunStoreContract(t, fake, func(t *testing.T) (uuid.UUID, store.SourceEnv) {
		src := store.SourceEnv{ID: uuid.New(), Slug: "dev", Name: "Development", ProjectID: uuid.NewString()}
		fake.AddSource(src)
		return uuid.New(), src
	})
}
