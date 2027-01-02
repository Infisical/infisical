package integrationtest

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/integration/models"
)

func TestFakeStore_Contract(t *testing.T) {
	s := NewFakeStore()
	RunStoreContract(t, s, func(t *testing.T) Fixture {
		in := &models.Integration{
			ID: uuid.NewString(), ProjectID: "project-1", Kind: "github", IntegrationAuthID: uuid.NewString(),
			Environment: models.Environment{ID: uuid.NewString(), Slug: "dev", Name: "Development"},
			SecretPath:  "/", IsActive: true,
		}
		s.Seed(in)
		return Fixture{Integration: in, Other: models.Environment{ID: uuid.NewString(), Slug: "prod", Name: "Production"}}
	})
}
