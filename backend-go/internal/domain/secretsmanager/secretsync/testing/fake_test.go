package secretsynctest

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/models"
)

func FakeSource(_ *testing.T) Source {
	return Source{
		ProjectID:   uuid.NewString(),
		Environment: models.Environment{ID: uuid.New(), Name: "Production", Slug: "prod"},
		Folder:      models.Folder{ID: uuid.New(), Path: "/"},
		Connection:  models.Connection{ID: uuid.New(), Name: "aws", App: "aws", OrgID: uuid.New()},
	}
}

func TestFakeStore_Contract(t *testing.T) {
	RunStoreContract(t, NewFakeStore(), FakeSource)
}
