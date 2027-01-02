package secretrotationtest

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretrotation/models"
)

func TestFakeStore_Contract(t *testing.T) {
	RunStoreContract(t, NewFakeStore(), func(*testing.T) Place {
		return Place{
			Location: models.Location{
				ProjectID: uuid.NewString(), EnvID: uuid.New(), EnvSlug: "dev", EnvName: "Development",
				FolderID: uuid.New(), FolderPath: "/",
			},
			Connection: models.Connection{ID: uuid.New(), Name: "pg", App: "postgres", OrgID: uuid.New()},
		}
	}, func(*testing.T, Place) uuid.UUID { return uuid.New() })
}
