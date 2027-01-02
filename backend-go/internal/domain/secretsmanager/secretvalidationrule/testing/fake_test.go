package secretvalidationruletest_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretvalidationrule/models"
	secretvalidationruletest "github.com/infisical/api/internal/domain/secretsmanager/secretvalidationrule/testing"
)

func TestFakeStore_Contract(t *testing.T) {
	fake := secretvalidationruletest.NewFakeStore()
	env := models.Environment{ID: uuid.New(), Name: "Development", Slug: "dev"}
	fake.AddEnvironment(env)
	secretvalidationruletest.RunStoreContract(t, fake, secretvalidationruletest.Fixtures{ProjectID: uuid.NewString(), Env: env})
}
