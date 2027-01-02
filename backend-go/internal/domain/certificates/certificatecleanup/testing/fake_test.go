package certificatecleanuptest_test

import (
	"testing"

	"github.com/google/uuid"

	certificatecleanuptest "github.com/infisical/api/internal/domain/certificates/certificatecleanup/testing"
)

func TestFakeStore_Contract(t *testing.T) {
	certificatecleanuptest.RunStoreContract(t, certificatecleanuptest.NewFakeStore(), func(*testing.T) string { return uuid.NewString() })
}
