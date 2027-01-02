package accessapprovalpolicytest_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/accessapprovalpolicy/models"
	accessapprovalpolicytest "github.com/infisical/api/internal/domain/secretsmanager/accessapprovalpolicy/testing"
)

func TestFakeStore_Contract(t *testing.T) {
	fake := accessapprovalpolicytest.NewFakeStore()
	fx := accessapprovalpolicytest.Fixtures{ProjectID: uuid.NewString(), OrgID: uuid.New(), UserID: uuid.NewString(),
		Username: "jane", GroupID: uuid.NewString(), Seed: fake.Seed}
	for i := range fx.Envs {
		fx.Envs[i] = models.Environment{ID: uuid.New(), Name: "Env", Slug: "env-" + uuid.NewString()[:6]}
		fake.AddEnvironment(fx.Envs[i])
	}
	accessapprovalpolicytest.RunStoreContract(t, fake, fx)
}
