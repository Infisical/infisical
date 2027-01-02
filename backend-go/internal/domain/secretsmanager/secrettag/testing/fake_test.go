package secrettagtest_test

import (
	"testing"

	"github.com/google/uuid"

	secrettagtest "github.com/infisical/api/internal/domain/secretsmanager/secrettag/testing"
)

func TestFakeStore_Contract(t *testing.T) {
	secrettagtest.RunStoreContract(t, secrettagtest.NewFakeStore(), func(*testing.T) string { return uuid.NewString() })
}
