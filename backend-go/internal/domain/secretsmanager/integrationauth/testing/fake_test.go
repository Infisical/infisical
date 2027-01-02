package integrationauthtest_test

import (
	"testing"

	"github.com/google/uuid"

	integrationauthtest "github.com/infisical/api/internal/domain/secretsmanager/integrationauth/testing"
)

func TestFakeStore_Contract(t *testing.T) {
	integrationauthtest.RunStoreContract(t, integrationauthtest.NewFakeStore(), func(*testing.T) string { return uuid.NewString() })
}
