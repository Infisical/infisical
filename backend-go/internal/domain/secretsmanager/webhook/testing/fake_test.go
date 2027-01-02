package webhooktest_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/webhook/models"
	webhooktest "github.com/infisical/api/internal/domain/secretsmanager/webhook/testing"
)

func TestFakeStore_Contract(t *testing.T) {
	fake := webhooktest.NewFakeStore()
	webhooktest.RunStoreContract(t, fake, func(_ *testing.T, slug string) (string, models.Environment) {
		project := uuid.NewString()
		env := models.Environment{ID: uuid.New(), Slug: slug, Name: slug}
		fake.AddEnvironment(project, env)
		return project, env
	})
}
