package honeytokentest_test

import (
	"testing"

	"github.com/google/uuid"

	honeytokentest "github.com/infisical/api/internal/domain/secretscanning/honeytoken/testing"
)

func TestFakeStore_Contract(t *testing.T) {
	f := honeytokentest.NewFakeStore()
	honeytokentest.RunStoreContract(t, f, f, func(*testing.T) (string, uuid.UUID) {
		org := uuid.New()
		return f.Project(org), org
	})
}
