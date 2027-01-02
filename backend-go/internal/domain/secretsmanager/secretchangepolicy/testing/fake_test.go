package secretchangepolicytest_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretchangepolicy/models"
	secretchangepolicytest "github.com/infisical/api/internal/domain/secretsmanager/secretchangepolicy/testing"
)

func TestFakeStore_Contract(t *testing.T) {
	fake := secretchangepolicytest.NewFakeStore()
	secretchangepolicytest.RunStoreContract(t, fake, secretchangepolicytest.Fixtures{
		ProjectID: uuid.NewString(), OrgID: uuid.New(),
		Envs:   [2]models.Environment{{ID: uuid.New(), Name: "Dev", Slug: "dev"}, {ID: uuid.New(), Name: "Prod", Slug: "prod"}},
		UserID: uuid.NewString(), Username: "jane", GroupID: uuid.NewString(), GroupMemberID: uuid.NewString(),
		Seed: fake.Seed,
	})
}
